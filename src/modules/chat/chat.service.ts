import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, ilike, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Role } from '../../common/auth.types.js';
import { DB, schema, type Db } from '../../db/db.js';
import { chatMessageRows } from '../notifications/emitters.js';
import { NotificationsService, type Executor } from '../notifications/notifications.service.js';
import { CHAT_MESSAGE_CEILING, SettingsService } from '../platform/settings.service.js';
import { CHAT_ALLOWED, StorageService, mimeFromName, uploadCeilings, UPLOAD_BODY_CEILING_BYTES } from '../storage/storage.service.js';
import { COVERAGE_STATUSES } from '../../common/coverage-status.js';
import { tierForBands } from '../influencers/tier.js';
import { ChatRealtimeService, conversationChannel, userChannel } from './chat.realtime.js';
import { realtimeTokenView } from './realtime-socket.js';

/**
 * Chat, as one model for all three relationships.
 *
 * A conversation is a pair of sides: the platform with an influencer, the platform with a brand, a
 * brand with an influencer. Everything else about it is derived, which is why this file has no
 * per-relationship branch in the read path: `scope` says what a viewer may list, `membership` says
 * which side of one thread they are on, and the kind of the thread is the only place the three
 * differ. The one place they genuinely differ is who may speak, and that is one rule, stated once in
 * `assertCanPost`.
 */

export const CONVERSATION_KINDS = ['ADMIN_INFLUENCER', 'ADMIN_BRAND', 'BRAND_INFLUENCER'] as const;
export const CONVERSATION_SIDES = ['PLATFORM', 'BRAND', 'INFLUENCER'] as const;
export const MESSAGE_REF_KINDS = ['CAMPAIGN', 'INVITATION', 'COVERAGE'] as const;
/**
 * Who may see a message. PUBLIC is what the two sides of a thread read. INTERNAL is the platform's own
 * annotation about a thread: it is written in the console, read only there, and never reaches either
 * party, their unread counts, their notifications or a thread's preview. The dispute surface is the
 * reason it exists: the platform has to be able to write down what it decided about a thread it
 * moderates without that note becoming a third voice the two sides have to interpret.
 */
export const MESSAGE_VISIBILITIES = ['PUBLIC', 'INTERNAL'] as const;

/**
 * The hard ceiling on one message. The stored setting is the number the send path enforces; this is the
 * ceiling the schema refuses above, because a zod schema is built once and cannot read a stored value.
 */
export const MESSAGE_MAX_LENGTH = CHAT_MESSAGE_CEILING;

/**
 * One attachment, named by the key the upload door minted. The name and the duration are the
 * sender's to state; the size and the type are read from the store when the message is sent, so a
 * client cannot describe a file as something it is not.
 */
export const attachmentClaimSchema = z.object({
  key: z.string().trim().min(1).max(512),
  name: z.string().trim().min(1).max(200),
  /** Seconds, for a video. Absent for a still, a document, and for anything the sender did not measure. */
  durationSeconds: z.number().int().min(0).max(6 * 60 * 60).optional(),
});

export const sendMessageSchema = z.object({
  // Words are optional when there is an attachment, because a photo is a whole message on its own.
  body: z.string().trim().max(MESSAGE_MAX_LENGTH),
  attachment: attachmentClaimSchema.optional(),
  // The app's retry token. Optional: a caller that sends once needs no identity for the send, and a
  // nonce is only there so a retried request lands as the same message rather than a second one.
  clientNonce: z.string().trim().min(1).max(64).optional(),
  // What this message is about, when it is about something. Checked against the thread's subjects
  // before it is stored, so a message can never carry another brand's coverage into a conversation.
  ref: z.object({ kind: z.enum(MESSAGE_REF_KINDS), id: z.string().uuid() }).optional(),
  // Absent means PUBLIC, which is what every surface sends today. INTERNAL is the platform's own note
  // and is refused for every other caller, so a party cannot write one into its own thread.
  visibility: z.enum(MESSAGE_VISIBILITIES).optional(),
});

export const messageQuerySchema = z.object({
  /** The oldest message the caller already has; the page ends there. */
  before: z.coerce.date().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

export const conversationQuerySchema = z.object({
  kind: z.enum(CONVERSATION_KINDS).optional(),
  q: z.string().trim().max(120).optional(),
  /**
   * The campaign strip's filter: threads that named this campaign. An invitation and a coverage
   * resolve to their campaign, so a brand filtering by campaign finds the thread it discussed the
   * invitation in without having to know what was last said there.
   */
  campaignId: z.string().uuid().optional(),
  /**
   * Threads with something new in them, or threads with nothing new. Read from the caller's own
   * mark, the same way a row's unreadCount is, so the filter and the badge can never disagree.
   * Spelled out as true/false rather than coerced, because a coerced boolean reads the string
   * 'false' as true.
   */
  unread: z.enum(['true', 'false']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export const messageSchema = z.object({
  id: z.string().uuid(),
  conversationId: z.string().uuid(),
  senderSide: z.enum(CONVERSATION_SIDES),
  senderName: z.string(),
  body: z.string(),
  /** PUBLIC for everything the two sides read, INTERNAL for a platform note only the console sees. */
  visibility: z.enum(MESSAGE_VISIBILITIES),
  ref: z.object({ kind: z.enum(MESSAGE_REF_KINDS), id: z.string().uuid() }).nullable(),
  /**
   * The message's one attachment. The key is what the download door takes, so it travels with the
   * message; the bytes and the type are the store's answer, not the sender's claim.
   */
  attachment: z
    .object({
      key: z.string(),
      name: z.string(),
      mime: z.string(),
      bytes: z.number().int(),
      durationSeconds: z.number().int().nullable(),
    })
    .nullable(),
  /** Whether the caller wrote it. Every surface draws the two sides differently, so the answer travels. */
  mine: z.boolean(),
  createdAt: z.coerce.date(),
});

export const messagePageSchema = z.object({
  items: z.array(messageSchema),
  /** True when older messages exist past the page. The list is read newest-first and reversed here. */
  hasMore: z.boolean(),
});

export const conversationRowSchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(CONVERSATION_KINDS),
  // Both subjects, named. An influencer reading a thread needs the brand's name; a brand needs hers;
  // an admin watching a brand-to-influencer thread needs both. One shape answers all three, so no
  // surface has to know which side it is on to read a row.
  participants: z.object({
    influencer: z
      .object({
        id: z.string().uuid(),
        name: z.string(),
        /**
         * Her band, computed from her own readings exactly the way discovery computes it. The stored
         * `influencers.tier` column is obsolete: it was hand-set, and a thread header that read it would put a
         * different tier in front of the same person than the card she was found on.
         */
        tier: z.string().nullable(),
        /** The platform's badge. `false` is an answer, not a missing one, so it is a boolean and not nullable. */
        verified: z.boolean(),
      })
      .nullable(),
    brand: z.object({ id: z.string().uuid(), name: z.string() }).nullable(),
  }),
  lastMessage: z
    .object({
      body: z.string(),
      senderSide: z.enum(CONVERSATION_SIDES),
      senderName: z.string(),
      /** So a row can draw a paperclip instead of an empty line when the last message was a file. */
      hasAttachment: z.boolean(),
      createdAt: z.coerce.date(),
    })
    .nullable(),
  /**
   * The campaign strip: the campaign this thread is currently about, taken from the most recent
   * message that named one. Derived on every read and stored nowhere, because a thread is a
   * relationship and its subject changes as the two sides talk.
   */
  campaign: z.object({ id: z.string().uuid(), name: z.string() }).nullable(),
  /**
   * The coverage this thread is currently about, when the most recent reference named one: the id and the status
   * the header's chip draws. Resolved on the server because the client would otherwise hold a ref it cannot read
   * without a second round trip per row, and because "the thread's coverage" has to mean the same thing the
   * campaign strip already means - the most recent reference, not a guess at the subject.
   */
  coverage: z.object({ id: z.string().uuid(), status: z.enum(COVERAGE_STATUSES) }).nullable(),
  lastMessageAt: z.coerce.date().nullable(),
  unreadCount: z.number().int(),
  createdAt: z.coerce.date(),
});

export const conversationPageSchema = z.object({
  items: z.array(conversationRowSchema),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});

export const realtimeTokenSchema = z.object({
  /** Null when the deployment has no Centrifugo token secret; the surfaces then poll over HTTP. */
  token: z.string().nullable(),
  url: z.string().nullable(),
  channels: z.array(z.string()),
  /** True only when the socket can actually be opened: a token, a URL a client can dial, and somewhere to forward it. */
  enabled: z.boolean(),
  /** Why it cannot be opened, when `enabled` is false. Null when the socket is live. */
  reason: z.enum(['NO_TOKEN_SECRET', 'NO_SOCKET_URL', 'NO_UPSTREAM']).nullable(),
});

/** What a sender asks to upload: a name, a type from the allowlist, and the size it claims. */
export const presignAttachmentSchema = z.object({
  fileName: z.string().trim().min(1).max(200),
  contentType: z.enum([...CHAT_ALLOWED] as [string, ...string[]]),
  /** Checked here so the caller learns the limit before uploading, and again when the message is sent. */
  // The schema refuses the absurd; the setting decides the real ceiling at the moment of the upload,
  // so raising it in the console does not need a deploy and this bound never has to move with it.
  byteSize: z.coerce.number().int().min(1).max(UPLOAD_BODY_CEILING_BYTES),
});

/** Where to put one message's attachment, and the limits it will be held to when it is sent. */
export const attachmentTicketSchema = z.object({
  url: z.string(),
  key: z.string(),
  method: z.literal('PUT'),
  expiresAt: z.coerce.date(),
  maxBytes: z.number().int(),
  allowedTypes: z.array(z.string()),
});

export const attachmentKeyQuerySchema = z.object({
  /** The key from the message's attachment. A key outside this conversation resolves to nothing. */
  key: z.string().trim().min(1).max(512),
});

/** A short-lived link. Never a permanent one, even where the deployment has a public object host. */
export const attachmentUrlSchema = z.object({
  url: z.string(),
  key: z.string(),
  expiresAt: z.coerce.date(),
});

/** Who is asking, and in which brand context. `brandId` is resolved by BrandWorkspaceGuard. */
export interface ChatViewer {
  userId: string;
  role: Role;
  brandId?: string;
}

type ConversationRow = typeof schema.conversations.$inferSelect;
type MessageRow = typeof schema.messages.$inferSelect;
type Side = (typeof CONVERSATION_SIDES)[number];
type Visibility = (typeof MESSAGE_VISIBILITIES)[number];

@Injectable()
export class ChatService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly notifications: NotificationsService,
    private readonly realtime: ChatRealtimeService,
    private readonly storage: StorageService,
    private readonly settings: SettingsService,
  ) {}

  // ---------------------------------------------------------------------------------------------
  // Reading
  // ---------------------------------------------------------------------------------------------

  /**
   * What a viewer may list. The platform sees every thread because it is a side of two of the three
   * and the moderator of the third; an influencer sees the threads she is the influencer of; a brand
   * sees the threads of the brand it is working in, never another brand's.
   */
  private async scope(viewer: ChatViewer) {
    if (viewer.role === 'PLATFORM_ADMIN') return undefined;
    if (viewer.role === 'INFLUENCER') {
      const me = await this.influencerFor(viewer.userId);
      return and(
        eq(schema.conversations.influencerId, me.id),
        inArray(schema.conversations.kind, ['ADMIN_INFLUENCER', 'BRAND_INFLUENCER']),
      );
    }
    if (!viewer.brandId) throw new ForbiddenException('A brand context is required');
    return and(
      eq(schema.conversations.brandId, viewer.brandId),
      inArray(schema.conversations.kind, ['ADMIN_BRAND', 'BRAND_INFLUENCER']),
    );
  }

  async list(viewer: ChatViewer, query: z.infer<typeof conversationQuerySchema>) {
    const scope = await this.scope(viewer);
    const where = and(
      scope,
      query.kind ? eq(schema.conversations.kind, query.kind) : undefined,
      // Search is over the counterpart's name, because a person looking for a thread remembers who
      // it was with, not what was said in it.
      query.q
        ? or(ilike(schema.influencers.displayName, `%${query.q}%`), ilike(schema.brands.name, `%${query.q}%`))
        : undefined,
      // The same resolution the strip uses, in one statement: a message names the campaign directly,
      // or names an invitation of it, or names a coverage of one of its invitations.
      query.campaignId ? this.campaignFilter(query.campaignId) : undefined,
      query.unread === undefined ? undefined : this.unreadFilter(viewer, query.unread === 'true'),
    );

    const [{ total }] = await this.db
      .select({ total: sql<number>`count(*)::int` })
      .from(schema.conversations)
      .leftJoin(schema.influencers, eq(schema.influencers.id, schema.conversations.influencerId))
      .leftJoin(schema.brands, eq(schema.brands.id, schema.conversations.brandId))
      .where(where);

    const rows = await this.db
      .select({
        id: schema.conversations.id,
        kind: schema.conversations.kind,
        influencerId: schema.conversations.influencerId,
        influencerName: schema.influencers.displayName,
        brandId: schema.conversations.brandId,
        brandName: schema.brands.name,
        lastMessageAt: schema.conversations.lastMessageAt,
        createdAt: schema.conversations.createdAt,
      })
      .from(schema.conversations)
      .leftJoin(schema.influencers, eq(schema.influencers.id, schema.conversations.influencerId))
      .leftJoin(schema.brands, eq(schema.brands.id, schema.conversations.brandId))
      .where(where)
      // A thread nobody has written in yet sorts by when it was opened, so a brand that starts one
      // sees it at the top instead of at the bottom of its own list.
      .orderBy(desc(sql`coalesce(${schema.conversations.lastMessageAt}, ${schema.conversations.createdAt})`))
      .limit(query.pageSize)
      .offset((query.page - 1) * query.pageSize);

    return {
      items: await this.decorate(viewer, rows),
      total,
      page: query.page,
      pageSize: query.pageSize,
    };
  }

  /** One page of a thread, newest last, so a surface can append it under what it already has. */
  async messages(viewer: ChatViewer, conversationId: string, query: z.infer<typeof messageQuerySchema>) {
    await this.loadFor(viewer, conversationId);
    const rows = await this.db
      .select()
      .from(schema.messages)
      .where(
        and(
          eq(schema.messages.conversationId, conversationId),
          // The one place the read path differs by role: a party never learns a note exists, and the
          // console reads the thread with its own notes in it.
          viewer.role === 'PLATFORM_ADMIN' ? undefined : eq(schema.messages.visibility, 'PUBLIC'),
          query.before ? lt(schema.messages.createdAt, query.before) : undefined,
        ),
      )
      .orderBy(desc(schema.messages.createdAt), desc(schema.messages.id))
      .limit(query.limit + 1);
    const hasMore = rows.length > query.limit;
    return {
      items: rows.slice(0, query.limit).reverse().map((row) => this.viewMessage(row, viewer)),
      hasMore,
    };
  }

  /** Where a surface opens its socket for this request. Null when the deployment cannot offer one. */
  publicSocketUrl(headers: { proto?: string; host?: string }): string | null {
    return this.realtime.publicUrl(headers);
  }

  /** Where the API forwards the upgrade. Null when no Centrifugo server URL is configured. */
  get socketTarget(): { host: string; port: number } | null {
    return this.realtime.socketTarget;
  }

  /**
   * The socket door, in one place: the token, the URL to open, and an honest answer when it cannot be opened.
   *
   * All three are decided together because the door used to answer `enabled: true` with `url: null` beside it -
   * a socket no client could open, advertised to every surface.
   */
  async realtimeDoor(
    viewer: ChatViewer,
    headers: { proto?: string; host?: string },
  ): Promise<{ token: string | null; url: string | null; channels: string[]; enabled: boolean; reason: string | null }> {
    const channels = await this.channelsFor(viewer);
    const token = this.tokenFor(viewer, channels);
    const url = this.publicSocketUrl(headers);
    const { enabled, reason } = realtimeTokenView({ token, url, target: this.socketTarget });
    return { token, url, channels, enabled, reason };
  }

  /** A connection token for these channels, or null when no token secret is configured. */
  tokenFor(viewer: ChatViewer, channels: string[]): string | null {
    return this.realtime.connectionToken(viewer.userId, channels);
  }

  /** The channels this viewer's socket may subscribe to: their own, and one per thread they can read. */
  async channelsFor(viewer: ChatViewer): Promise<string[]> {
    const rows = await this.db
      .select({ id: schema.conversations.id })
      .from(schema.conversations)
      .where(await this.scope(viewer));
    return [userChannel(viewer.userId), ...rows.map((row) => conversationChannel(row.id))];
  }

  // ---------------------------------------------------------------------------------------------
  // Writing
  // ---------------------------------------------------------------------------------------------

  async send(viewer: ChatViewer, conversationId: string, input: z.infer<typeof sendMessageSchema>) {
    const { conversation, side, name, visibility } = await this.validateMessageSend(viewer, conversationId, input);
    const attachment = input.attachment ? await this.storeAttachment(conversation, input.attachment) : null;

    const [inserted] = await this.db
      .insert(schema.messages)
      .values({
        conversationId,
        senderUserId: viewer.userId,
        senderSide: side,
        senderName: name,
        visibility,
        body: input.body,
        clientNonce: input.clientNonce ?? null,
        refKind: input.ref?.kind ?? null,
        refId: input.ref?.id ?? null,
        ...attachment,
      })
      .onConflictDoNothing()
      .returning();

    if (!inserted) return this.findDuplicateNonceMessage(viewer, conversationId, input.clientNonce ?? '');
    if (visibility === 'PUBLIC') await this.publishPublicMessage(conversationId, inserted, viewer);
    return this.viewMessage(inserted, viewer);
  }

  private async validateMessageSend(viewer: ChatViewer, conversationId: string, input: z.infer<typeof sendMessageSchema>) {
    const { messageMaxLength } = await this.settings.get('chat');
    if (input.body && input.body.length > messageMaxLength) {
      throw new BadRequestException(`A message is limited to ${messageMaxLength} characters`);
    }
    const loaded = await this.loadFor(viewer, conversationId);
    const visibility: Visibility = input.visibility ?? 'PUBLIC';
    if (visibility === 'INTERNAL') {
      if (viewer.role !== 'PLATFORM_ADMIN') throw new ForbiddenException('Only the platform writes an internal note');
      if (input.ref) throw new BadRequestException('An internal note cannot carry a reference');
    }
    this.assertCanPost(loaded.side, loaded.conversation, visibility);
    if (input.ref) await this.assertRefVisible(loaded.conversation, input.ref);
    if (!input.body && !input.attachment) throw new BadRequestException('A message needs words or an attachment');
    return { ...loaded, visibility };
  }

  private async findDuplicateNonceMessage(viewer: ChatViewer, conversationId: string, clientNonce: string) {
    const [prior] = await this.db
      .select()
      .from(schema.messages)
      .where(
        and(
          eq(schema.messages.conversationId, conversationId),
          eq(schema.messages.senderUserId, viewer.userId),
          eq(schema.messages.clientNonce, clientNonce),
        ),
      );
    if (!prior) throw new BadRequestException('The message could not be written');
    return this.viewMessage(prior, viewer);
  }

  private async publishPublicMessage(
    conversationId: string,
    inserted: typeof schema.messages.$inferSelect,
    viewer: ChatViewer,
  ) {
    await this.db
      .update(schema.conversations)
      .set({ lastMessageAt: inserted.createdAt, updatedAt: new Date() })
      .where(eq(schema.conversations.id, conversationId));
    const rows = await chatMessageRows(this.db, conversationId, inserted.id);
    await this.notifications.emit(this.db, rows);
    await Promise.all([
      this.realtime.publish(conversationChannel(conversationId), {
        type: 'message',
        conversationId,
        message: this.viewMessage(inserted, viewer),
      }),
      ...rows.map((row) => this.realtime.publish(userChannel(row.userId), { type: 'conversation', conversationId })),
    ]);
  }

  async markRead(viewer: ChatViewer, conversationId: string) {
    await this.loadFor(viewer, conversationId);
    const now = new Date();
    await this.db
      .insert(schema.conversationReads)
      .values({ conversationId, userId: viewer.userId, lastReadAt: now })
      .onConflictDoUpdate({
        target: [schema.conversationReads.conversationId, schema.conversationReads.userId],
        // Reading again can only move the mark forward: a late request must not unread what a
        // person has already seen.
        set: { lastReadAt: sql`greatest(${schema.conversationReads.lastReadAt}, ${now})` },
      });
    return { conversationId, lastReadAt: now };
  }

  /**
   * A place to upload one message's attachment. The thread decides the key's prefix, so an upload
   * minted here can only ever be attached to a message in this thread.
   */
  async presignAttachment(viewer: ChatViewer, conversationId: string, input: { fileName: string; contentType: string; byteSize: number }) {
    await this.loadFor(viewer, conversationId);
    return this.storage.uploadForConversation(conversationId, input);
  }

  /**
   * A short-lived link to one attachment of a thread the caller is a side of. The membership check
   * comes first: an attachment is as private as the conversation it was sent in, and the key alone
   * is not a permission.
   */
  async attachmentUrl(viewer: ChatViewer, conversationId: string, key: string) {
    const { conversation } = await this.loadFor(viewer, conversationId);
    const object = await this.storage.downloadForConversation(conversation.id, key);
    return { url: object.url, key: object.key, expiresAt: object.expiresAt };
  }

  /** The influencer's thread with the platform, opened the first time either side needs it. */
  async openSupport(viewer: ChatViewer) {
    if (viewer.role !== 'INFLUENCER') throw new ForbiddenException('Only an influencer has a support thread');
    const me = await this.influencerFor(viewer.userId);
    const conversation = await this.getOrCreate({
      kind: 'ADMIN_INFLUENCER',
      influencerId: me.id,
      brandId: null,
      createdByUserId: viewer.userId,
    });
    return (await this.decorate(viewer, [this.rowOf(conversation, me, null)]))[0];
  }

  /**
   * The brand's thread with the platform, opened the first time either side needs it. The mirror of
   * an influencer's support thread: the side that needs the platform should not have to wait for the
   * platform to notice it first.
   */
  async openBrandSupport(viewer: ChatViewer) {
    if (!viewer.brandId) throw new ForbiddenException('A brand context is required');
    const [brand] = await this.db
      .select({ id: schema.brands.id, name: schema.brands.name })
      .from(schema.brands)
      .where(eq(schema.brands.id, viewer.brandId));
    if (!brand) throw new NotFoundException('No such brand');
    const conversation = await this.getOrCreate({
      kind: 'ADMIN_BRAND',
      influencerId: null,
      brandId: viewer.brandId,
      createdByUserId: viewer.userId,
    });
    return (await this.decorate(viewer, [this.rowOf(conversation, null, brand)]))[0];
  }

  async openAdminInfluencer(viewer: ChatViewer, influencerId: string) {
    const [influencer] = await this.db
      .select({ id: schema.influencers.id, name: schema.influencers.displayName })
      .from(schema.influencers)
      .where(eq(schema.influencers.id, influencerId));
    if (!influencer) throw new NotFoundException('No such influencer');
    const conversation = await this.getOrCreate({
      kind: 'ADMIN_INFLUENCER',
      influencerId,
      brandId: null,
      createdByUserId: viewer.userId,
    });
    return (await this.decorate(viewer, [this.rowOf(conversation, influencer, null)]))[0];
  }

  async openAdminBrand(viewer: ChatViewer, brandId: string) {
    const [brand] = await this.db
      .select({ id: schema.brands.id, name: schema.brands.name })
      .from(schema.brands)
      .where(eq(schema.brands.id, brandId));
    if (!brand) throw new NotFoundException('No such brand');
    const conversation = await this.getOrCreate({
      kind: 'ADMIN_BRAND',
      influencerId: null,
      brandId,
      createdByUserId: viewer.userId,
    });
    return (await this.decorate(viewer, [this.rowOf(conversation, null, brand)]))[0];
  }

  /**
   * A brand opening a thread with an influencer. Only a profile the platform stands behind can be
   * written to: a pending signup is not a person an advertiser has been introduced to.
   */
  /**
   * The thread a brand and an influencer get once they have reached an agreement, opened by whichever
   * side completed it. It is the same one-thread-per-pair rule as the rest of the module, so a second
   * campaign between the same two people returns the thread they already have instead of a new inbox.
   *
   * Deliberately not guarded on the influencer being approved or visible: the invitation exists, so
   * the relationship does, and a thread the campaign side is owed must not depend on a badge.
   */
  async ensureBrandInfluencerThread(
    input: {
      brandId: string;
      influencerId: string;
      createdByUserId: string | null;
    },
    // The agreement that opens the thread is written in the same transaction as the acceptance, so the
    // caller passes the transaction in. A run that dies between the two would otherwise leave an
    // agreement with no inbox.
    exec: Executor = this.db,
  ): Promise<ConversationRow> {
    return this.getOrCreate(
      {
        kind: 'BRAND_INFLUENCER',
        influencerId: input.influencerId,
        brandId: input.brandId,
        createdByUserId: input.createdByUserId,
      },
      exec,
    );
  }

  async openBrandInfluencer(viewer: ChatViewer, influencerId: string) {
    if (!viewer.brandId) throw new ForbiddenException('A brand context is required');
    const [influencer] = await this.db
      .select({ id: schema.influencers.id, name: schema.influencers.displayName })
      .from(schema.influencers)
      .where(
        and(
          eq(schema.influencers.id, influencerId),
          eq(schema.influencers.approvalStatus, 'APPROVED'),
          eq(schema.influencers.isVisible, true),
        ),
      );
    if (!influencer) throw new NotFoundException('No such influencer');
    const [brand] = await this.db
      .select({ id: schema.brands.id, name: schema.brands.name })
      .from(schema.brands)
      .where(eq(schema.brands.id, viewer.brandId));
    const conversation = await this.getOrCreate({
      kind: 'BRAND_INFLUENCER',
      influencerId,
      brandId: viewer.brandId,
      createdByUserId: viewer.userId,
    });
    return (await this.decorate(viewer, [this.rowOf(conversation, influencer, brand ?? null)]))[0];
  }

  // ---------------------------------------------------------------------------------------------
  // Rules
  // ---------------------------------------------------------------------------------------------

  /**
   * Who may read one thread, and as which side. A thread that exists but is not this person's answers
   * "not found" rather than "forbidden", the same way a brand's coverage does: an id somebody may not
   * use must not be confirmed to exist.
   */
  private async loadFor(viewer: ChatViewer, conversationId: string) {
    const [conversation] = await this.db
      .select()
      .from(schema.conversations)
      .where(eq(schema.conversations.id, conversationId));
    if (!conversation) throw new NotFoundException('No such conversation');
    return { conversation, ...(await this.membership(viewer, conversation)) };
  }

  private async membership(viewer: ChatViewer, conversation: ConversationRow): Promise<{ side: Side; name: string }> {
    if (viewer.role === 'PLATFORM_ADMIN') {
      return { side: 'PLATFORM', name: (await this.nameOf(viewer.userId)) ?? 'ZMarketeer' };
    }
    if (viewer.role === 'INFLUENCER') {
      const me = await this.influencerFor(viewer.userId);
      if (conversation.influencerId !== me.id) throw new NotFoundException('No such conversation');
      return { side: 'INFLUENCER', name: me.name };
    }
    if (!viewer.brandId || conversation.brandId !== viewer.brandId) {
      throw new NotFoundException('No such conversation');
    }
    return { side: 'BRAND', name: (await this.nameOf(viewer.userId)) ?? 'البراند' };
  }

  /**
   * The one rule that is not the same for all three: the platform moderates a brand-to-influencer
   * thread and does not speak in it. A staff message there would be a third voice in a two-party
   * conversation, signed by neither party, and the brand and the influencer would both have to
   * decide whether it counted.
   */
  private assertCanPost(side: Side, conversation: ConversationRow, visibility: Visibility = 'PUBLIC') {
    // An internal note is not a message: neither side receives it, so writing one is not the platform
    // joining a two-party conversation. It is the platform writing down what it decided about that
    // conversation, which is exactly the thread the rule would otherwise keep it out of.
    if (visibility === 'INTERNAL') return;
    if (side === 'PLATFORM' && conversation.kind === 'BRAND_INFLUENCER') {
      throw new ForbiddenException('The platform reads this thread and does not post in it');
    }
  }

  /**
   * A reference is a claim about an entity, so it is checked against what the thread's subjects can
   * see before it is stored: a campaign of the thread's brand, a coverage or invitation of one of its
   * two people. A reference nobody can resolve would render as a card pointing at a stranger's work.
   */
  private async assertRefVisible(conversation: ConversationRow, ref: { kind: string; id: string }) {
    if (ref.kind === 'CAMPAIGN') {
      const [row] = await this.db
        .select({ brandId: schema.campaigns.brandId })
        .from(schema.campaigns)
        .where(eq(schema.campaigns.id, ref.id));
      if (!row) throw new BadRequestException('No such campaign');
      if (conversation.brandId && row.brandId !== conversation.brandId) {
        throw new BadRequestException('That campaign is not part of this conversation');
      }
      return;
    }
    if (ref.kind === 'COVERAGE') {
      const [row] = await this.db
        .select({ brandId: schema.campaigns.brandId, influencerId: schema.invitations.influencerId })
        .from(schema.coverages)
        .innerJoin(schema.invitations, eq(schema.invitations.id, schema.coverages.invitationId))
        .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
        .where(eq(schema.coverages.id, ref.id));
      if (!row) throw new BadRequestException('No such coverage');
      this.assertSubject(conversation, row);
      return;
    }
    const [row] = await this.db
      .select({ brandId: schema.campaigns.brandId, influencerId: schema.invitations.influencerId })
      .from(schema.invitations)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(eq(schema.invitations.id, ref.id));
    if (!row) throw new BadRequestException('No such invitation');
    this.assertSubject(conversation, row);
  }

  private assertSubject(conversation: ConversationRow, row: { brandId: string; influencerId: string }) {
    if (conversation.brandId && row.brandId !== conversation.brandId) {
      throw new BadRequestException('That is not part of this conversation');
    }
    if (conversation.influencerId && row.influencerId !== conversation.influencerId) {
      throw new BadRequestException('That is not part of this conversation');
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Pieces
  // ---------------------------------------------------------------------------------------------

  /**
   * One thread per pair, created on first use. The unique indexes in the schema are what make that
   * true under two simultaneous first messages, so a lost race re-reads instead of failing.
   */
  private async getOrCreate(
    input: {
      kind: ConversationRow['kind'];
      influencerId: string | null;
      brandId: string | null;
      createdByUserId: string | null;
    },
    exec: Executor = this.db,
  ): Promise<ConversationRow> {
    const match = and(
      eq(schema.conversations.kind, input.kind),
      input.influencerId
        ? eq(schema.conversations.influencerId, input.influencerId)
        : isNull(schema.conversations.influencerId),
      input.brandId ? eq(schema.conversations.brandId, input.brandId) : isNull(schema.conversations.brandId),
    );
    const [existing] = await exec.select().from(schema.conversations).where(match);
    if (existing) return existing;
    const [created] = await exec
      .insert(schema.conversations)
      .values({
        kind: input.kind,
        influencerId: input.influencerId,
        brandId: input.brandId,
        createdByUserId: input.createdByUserId,
      })
      .onConflictDoNothing()
      .returning();
    if (created) return created;
    const [raced] = await exec.select().from(schema.conversations).where(match);
    if (!raced) throw new BadRequestException('The conversation could not be opened');
    return raced;
  }

  /**
   * The attachment a sender names, checked against the store rather than trusted.
   *
   * A presigned PUT cannot stop a client from sending more bytes or another type than it asked for,
   * so the object itself is read back: it must sit under this conversation's prefix, it must exist,
   * it must be within the ceiling, and its type must be one the allowlist names. What gets stored is
   * what the object is, never what the sender said it was.
   */
  private async storeAttachment(
    conversation: ConversationRow,
    claimed: { key: string; name: string; durationSeconds?: number },
  ) {
    const prefix = `conversations/${conversation.id.toLowerCase()}/`;
    if (!claimed.key.toLowerCase().startsWith(prefix)) {
      throw new BadRequestException('That attachment belongs to another conversation');
    }
    const stored = await this.storage.statObject(claimed.key);
    if (!stored || stored.bytes <= 0) throw new BadRequestException('That attachment was not uploaded');
    const { chatBytes } = await uploadCeilings(this.settings);
    if (stored.bytes > chatBytes) {
      throw new BadRequestException(`Attachments are limited to ${Math.round(chatBytes / (1024 * 1024))} MB`);
    }
    const mime = stored.contentType ?? mimeFromName(claimed.name);
    if (!mime || !CHAT_ALLOWED.includes(mime)) throw new BadRequestException('That file type is not allowed');
    return {
      attachmentKey: claimed.key,
      attachmentMime: mime,
      attachmentName: claimed.name,
      attachmentBytes: stored.bytes,
      attachmentDurationSeconds: claimed.durationSeconds ?? null,
    };
  }

  /**
   * Threads that named this campaign in any message, resolving an invitation and a coverage to the
   * campaign they hang off. Broader than the strip on purpose: the strip says what a thread is about
   * now, and the filter is how a person finds a thread they discussed a campaign in, which stays true
   * after the conversation moves on. Both resolve a reference the same way, so they cannot disagree
   * about what a message is about.
   */
  /**
   * Threads with something unread for this caller, or threads with nothing unread. The condition is
   * the same one the row's unreadCount is counted from: a message newer than the caller's own mark,
   * and never one they wrote. A thread they have never opened has no mark, so it is unread from its
   * first message.
   */
  private unreadFilter(viewer: ChatViewer, want: boolean) {
    const any = sql`exists (
      select 1 from ${schema.messages} m
      left join ${schema.conversationReads} r
        on r.conversation_id = m.conversation_id and r.user_id = ${viewer.userId}
      where m.conversation_id = ${schema.conversations.id}
        and m.visibility = 'PUBLIC'
        and m.created_at > coalesce(r.last_read_at, 'epoch'::timestamptz)
        and (m.sender_user_id is null or m.sender_user_id <> ${viewer.userId})
    )`;
    return want ? any : sql`not ${any}`;
  }

  private campaignFilter(campaignId: string) {
    return sql`exists (
      select 1 from ${schema.messages} m
      left join ${schema.invitations} i on i.id = m.ref_id and m.ref_kind = 'INVITATION'
      left join ${schema.coverages} cv on cv.id = m.ref_id and m.ref_kind = 'COVERAGE'
      left join ${schema.invitations} ci on ci.id = cv.invitation_id
      where m.conversation_id = ${schema.conversations.id}
        and (
          (m.ref_kind = 'CAMPAIGN' and m.ref_id = ${campaignId})
          or i.campaign_id = ${campaignId}
          or ci.campaign_id = ${campaignId}
        )
    )`;
  }

  /**
   * The campaign each of these threads is currently about: the most recent message that referenced
   * anything, resolved to a campaign. A campaign names itself; an invitation and a coverage name the
   * campaign they hang off.
   */
  private async subjectsOf(conversationIds: string[]): Promise<{
    campaign: Map<string, { id: string; name: string }>;
    coverage: Map<string, { id: string; status: (typeof COVERAGE_STATUSES)[number] }>;
  }> {
    const refs = await this.db
      .select({ conversationId: schema.messages.conversationId, kind: schema.messages.refKind, id: schema.messages.refId })
      .from(schema.messages)
      .where(
        and(
          inArray(schema.messages.conversationId, conversationIds),
          isNotNull(schema.messages.refKind),
          // The database refuses a note with a reference; this keeps the derivation honest even if a
          // future migration relaxes that.
          eq(schema.messages.visibility, 'PUBLIC'),
        ),
      )
      .orderBy(desc(schema.messages.createdAt), desc(schema.messages.id));
    const latest = new Map<string, { kind: string; id: string }>();
    for (const ref of refs) {
      if (ref.kind && ref.id && !latest.has(ref.conversationId)) latest.set(ref.conversationId, { kind: ref.kind, id: ref.id });
    }
    const out = new Map<string, { id: string; name: string }>();
    const coverage = new Map<string, { id: string; status: (typeof COVERAGE_STATUSES)[number] }>();
    if (latest.size === 0) return { campaign: out, coverage };

    const campaignOf = new Map<string, string>();
    const invitationIds: string[] = [];
    const coverageIds: string[] = [];
    for (const [conversationId, ref] of latest) {
      if (ref.kind === 'CAMPAIGN') campaignOf.set(conversationId, ref.id);
      else if (ref.kind === 'INVITATION') invitationIds.push(ref.id);
      else coverageIds.push(ref.id);
    }
    if (invitationIds.length) {
      const rows = await this.db
        .select({ id: schema.invitations.id, campaignId: schema.invitations.campaignId })
        .from(schema.invitations)
        .where(inArray(schema.invitations.id, invitationIds));
      const byId = new Map(rows.map((row) => [row.id, row.campaignId]));
      for (const [conversationId, ref] of latest) {
        const campaignId = byId.get(ref.id);
        if (ref.kind === 'INVITATION' && campaignId) campaignOf.set(conversationId, campaignId);
      }
    }
    if (coverageIds.length) {
      const rows = await this.db
        .select({ id: schema.coverages.id, status: schema.coverages.status, campaignId: schema.invitations.campaignId })
        .from(schema.coverages)
        .innerJoin(schema.invitations, eq(schema.invitations.id, schema.coverages.invitationId))
        .where(inArray(schema.coverages.id, coverageIds));
      const byId = new Map(rows.map((row) => [row.id, row]));
      for (const [conversationId, ref] of latest) {
        const row = byId.get(ref.id);
        if (ref.kind !== 'COVERAGE' || !row) continue;
        campaignOf.set(conversationId, row.campaignId);
        coverage.set(conversationId, { id: row.id, status: row.status });
      }
    }

    const ids = [...new Set(campaignOf.values())];
    if (ids.length === 0) return { campaign: out, coverage };
    const campaigns = await this.db
      .select({ id: schema.campaigns.id, name: schema.campaigns.name })
      .from(schema.campaigns)
      .where(inArray(schema.campaigns.id, ids));
    const named = new Map(campaigns.map((campaign) => [campaign.id, campaign]));
    for (const [conversationId, campaignId] of campaignOf) {
      const campaign = named.get(campaignId);
      if (campaign) out.set(conversationId, { id: campaign.id, name: campaign.name });
    }
    return { campaign: out, coverage };
  }

  /**
   * Her band and the platform's badge, for one page of threads.
   *
   * The readings are the verified accounts' largest follower count and their best engagement, which is what the
   * discovery card shows and what the bands are written against; one grouped subquery per page, not one per row.
   */
  private async influencerFacts(ids: string[]) {
    const out = new Map<string, { tier: string | null; verified: boolean }>();
    if (ids.length === 0) return out;
    const bands = await this.settings.get('tiers');
    const rows = await this.db
      .select({
        id: schema.influencers.id,
        verified: schema.influencers.isVerified,
        followers: sql<number>`(select coalesce(max(a.followers), 0) from ${schema.influencerAccounts} a where a.influencer_id = ${schema.influencers.id} and a.status = 'VERIFIED')`,
        engagementRate: sql<
          number | null
        >`(select max(a.engagement_rate) from ${schema.influencerAccounts} a where a.influencer_id = ${schema.influencers.id} and a.status = 'VERIFIED')`,
      })
      .from(schema.influencers)
      .where(inArray(schema.influencers.id, ids));
    for (const row of rows) {
      out.set(row.id, {
        tier: tierForBands(bands, { followers: row.followers, engagementRate: row.engagementRate }),
        verified: row.verified,
      });
    }
    return out;
  }

  private async influencerFor(userId: string): Promise<{ id: string; name: string }> {
    const [row] = await this.db
      .select({ id: schema.influencers.id, name: schema.influencers.displayName })
      .from(schema.influencers)
      .where(eq(schema.influencers.userId, userId));
    if (!row) throw new ForbiddenException('No influencer profile for this account');
    return row;
  }

  private async nameOf(userId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ name: schema.users.fullName })
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    return row?.name ?? null;
  }

  private rowOf(
    conversation: ConversationRow,
    influencer: { id: string; name: string } | null,
    brand: { id: string; name: string } | null,
  ) {
    return {
      id: conversation.id,
      kind: conversation.kind,
      influencerId: conversation.influencerId,
      influencerName: influencer?.id === conversation.influencerId ? influencer.name : null,
      brandId: conversation.brandId,
      brandName: brand?.id === conversation.brandId ? brand.name : null,
      lastMessageAt: conversation.lastMessageAt,
      createdAt: conversation.createdAt,
    };
  }

  /** Adds the two things a list row needs and a row cannot know about itself: preview and unread. */
  private async decorate(viewer: ChatViewer, rows: Array<ReturnType<ChatService['rowOf']>>) {
    if (rows.length === 0) return [] as z.infer<typeof conversationRowSchema>[];
    const ids = rows.map((row) => row.id);

    // The preview is the newest message in each thread, read as one row per conversation rather than
    // by matching last_message_at. That match was an equality between the message's microsecond
    // created_at and a millisecond value written back from JavaScript, so it missed and every row
    // fell back to "no messages yet" while the thread held them. The stored sort key is still what
    // orders the list; it is no longer what decides whether a preview exists.
    const previews = await this.db
      .selectDistinctOn([schema.messages.conversationId], {
        conversationId: schema.messages.conversationId,
        body: schema.messages.body,
        senderSide: schema.messages.senderSide,
        senderName: schema.messages.senderName,
        attachmentKey: schema.messages.attachmentKey,
        createdAt: schema.messages.createdAt,
      })
      .from(schema.messages)
      // A thread's preview is the newest message either side could read, so a note can never become
      // what a brand or an influencer sees of their own thread.
      .where(and(inArray(schema.messages.conversationId, ids), eq(schema.messages.visibility, 'PUBLIC')))
      .orderBy(schema.messages.conversationId, desc(schema.messages.createdAt), desc(schema.messages.id));
    const preview = new Map<string, (typeof previews)[number]>();
    for (const row of previews) if (!preview.has(row.conversationId)) preview.set(row.conversationId, row);

    // Unread is counted from the reader's own mark, and a person's own messages are never unread to
    // them: a thread with no mark at all is unread from its first message.
    const unread = await this.db
      .select({ conversationId: schema.messages.conversationId, count: sql<number>`count(*)::int` })
      .from(schema.messages)
      .leftJoin(
        schema.conversationReads,
        and(
          eq(schema.conversationReads.conversationId, schema.messages.conversationId),
          eq(schema.conversationReads.userId, viewer.userId),
        ),
      )
      .where(
        and(
          inArray(schema.messages.conversationId, ids),
          // An unread badge counts what a person has not read, and a person never has an internal note
          // to read.
          eq(schema.messages.visibility, 'PUBLIC'),
          sql`${schema.messages.createdAt} > coalesce(${schema.conversationReads.lastReadAt}, 'epoch'::timestamptz)`,
          or(isNull(schema.messages.senderUserId), sql`${schema.messages.senderUserId} <> ${viewer.userId}`),
        ),
      )
      .groupBy(schema.messages.conversationId);
    const unreadBy = new Map(unread.map((row) => [row.conversationId, row.count]));
    const subjects = await this.subjectsOf(ids);
    const facts = await this.influencerFacts([
      ...new Set(rows.map((row) => row.influencerId).filter((id): id is string => Boolean(id))),
    ]);

    return rows.map((row) => {
      const last = preview.get(row.id);
      return {
        id: row.id,
        kind: row.kind,
        participants: {
          influencer:
            row.influencerId && row.influencerName
              ? {
                  id: row.influencerId,
                  name: row.influencerName,
                  tier: facts.get(row.influencerId)?.tier ?? null,
                  verified: facts.get(row.influencerId)?.verified ?? false,
                }
              : null,
          brand: row.brandId && row.brandName ? { id: row.brandId, name: row.brandName } : null,
        },
        lastMessage: last
          ? {
              body: last.body,
              senderSide: last.senderSide,
              senderName: last.senderName,
              hasAttachment: Boolean(last.attachmentKey),
              createdAt: last.createdAt,
            }
          : null,
        campaign: subjects.campaign.get(row.id) ?? null,
        coverage: subjects.coverage.get(row.id) ?? null,
        lastMessageAt: row.lastMessageAt,
        unreadCount: unreadBy.get(row.id) ?? 0,
        createdAt: row.createdAt,
      } satisfies z.infer<typeof conversationRowSchema>;
    });
  }

  private viewMessage(row: MessageRow, viewer: ChatViewer): z.infer<typeof messageSchema> {
    return {
      id: row.id,
      conversationId: row.conversationId,
      senderSide: row.senderSide,
      senderName: row.senderName,
      body: row.body,
      visibility: row.visibility,
      ref: row.refKind && row.refId ? { kind: row.refKind, id: row.refId } : null,
      attachment:
        row.attachmentKey && row.attachmentMime && row.attachmentName && row.attachmentBytes !== null
          ? {
              key: row.attachmentKey,
              name: row.attachmentName,
              mime: row.attachmentMime,
              bytes: row.attachmentBytes,
              durationSeconds: row.attachmentDurationSeconds ?? null,
            }
          : null,
      mine: row.senderUserId === viewer.userId,
      createdAt: row.createdAt,
    };
  }
}
