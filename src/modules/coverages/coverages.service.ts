import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, desc, eq, gte, inArray, isNotNull, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { BrandContext } from '../../common/auth.types.js';
import { operatingDayAgo } from '../../common/local-day.js';
import { DB, schema, type Db } from '../../db/db.js';
import { assertExecutionTransition } from '../campaigns/state.js';
import { SettlementsService } from '../campaigns/settlements.service.js';
import { coverageReviewedRows, coverageSubmittedRows } from '../notifications/emitters.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { recordAudit } from '../platform/audit.service.js';
import { StorageService } from '../storage/storage.service.js';
import { archiveStateFor, type ArchivedPostSnapshot } from '../social/archive-snapshot.js';
import { dailyDeltas, type DailyPoint } from '../social/coverage-daily.js';
import { ProviderRegistryService } from '../social/providers/provider-registry.service.js';

/**
 * How many decided reviews a figure needs before it may be called an average.
 *
 * Five is the floor the review lane set and it is kept here rather than in the reader, because a screen that draws
 * a mean over two reviews is the same lie as one that draws an invented number.
 */
export const REVIEW_ESTIMATE_FLOOR_SAMPLES = 5;

/** The channels a coverage can be published on. One list, so a filter cannot drift from the enum. */
export const COVERAGE_PLATFORMS = ['INSTAGRAM', 'TIKTOK', 'SNAPCHAT', 'YOUTUBE', 'X', 'FACEBOOK'] as const;
export type CoveragePlatform = (typeof COVERAGE_PLATFORMS)[number];

/**
 * A comment is a sentence and nothing else. No status, no decision, no figure: the moment a comment
 * could carry any of those it would be a second way to decide, and the decision already has one door.
 */
export const coverageCommentSchema = z.object({
  body: z.string().trim().min(1).max(2000),
});

export const submitSchema = z
  .object({
    platform: z.enum(COVERAGE_PLATFORMS),
    format: z.enum(['POST', 'STORY', 'REEL', 'VIDEO', 'TWEET']),
    url: z.string().url().optional(),
    mediaKey: z.string().min(1).optional(),
    // Optional: a campaign that owes one story on Instagram and one reel on it needs no key, but a
    // campaign that owes three stories does, or the three would share one identity.
    deliverableKey: z.string().trim().min(1).max(60).optional(),
  })
  .refine((v) => Boolean(v.url || v.mediaKey), { message: 'Provide a published url or an uploaded media key' });

export type ReviewInput = z.infer<typeof reviewSchema>;

export const reviewSchema = z
  .object({
    status: z.enum(['APPROVED', 'REVISION_REQUESTED', 'REJECTED']),
    feedback: z.string().max(2000).optional(),
  })
  // Only a rejection has to say why: the action that sends it promises a reason in its own words
  // (رفض مع السبب), and the influencer cannot act on a rejection without one. A revision request is a
  // nudge and does not promise a reason, so it is accepted without words.
  .refine((v) => v.status !== 'REJECTED' || Boolean(v.feedback?.trim()), {
    message: 'A rejection has to carry the reason',
  });

/**
 * The slots an invitation's ask creates.
 *
 * One deliverable of quantity one is its own key. Three Stories are three slots, because a resubmission
 * replaces the row it supersedes: three rows with one key cannot exist, so the count has to live in the key.
 * An invitation with no list has no slots, and the coverage's own key is the answer, which is what every
 * invitation written before the field meant.
 */
export function deliverableSlots(deliverables: { key: string; quantity: number }[] | null | undefined): string[] | null {
  if (!deliverables || deliverables.length === 0) return null;
  return deliverables.flatMap((deliverable) =>
    Array.from({ length: Math.max(1, deliverable.quantity) }, (_, index) =>
      deliverable.quantity > 1 ? `${deliverable.key}#${index + 1}` : deliverable.key,
    ),
  );
}

/**
 * The one slot a coverage answers when it names no key of its own.
 *
 * A coverage says what it is - a platform and a format - and the invitation says what it asked for. When the
 * ask holds exactly one deliverable of that platform and format, and it is one piece rather than three, that
 * deliverable is the answer and the key need not be echoed back: a campaign that owes one Story on Instagram
 * and one Reel on it is answered by filing a Story and a Reel, which is what `submitSchema` promises. A
 * campaign that owes three Stories does need the key, because three pieces share one platform and one format
 * and only the key says which of the three arrived.
 *
 * Compared without case, because the campaign writes `INSTAGRAM` and an app may send `instagram`; the two are
 * the same platform, and a refusal over capitalisation would be a bug a brand could never diagnose.
 */
export function matchSlot(
  deliverables: { key: string; platform: string; format: string; quantity: number }[] | null | undefined,
  platform: string,
  format: string,
): string | null {
  if (!deliverables || deliverables.length === 0) return null;
  const same = deliverables.filter(
    (deliverable) =>
      deliverable.platform.toUpperCase() === platform.toUpperCase() && deliverable.format.toUpperCase() === format.toUpperCase(),
  );
  return same.length === 1 && Math.max(1, same[0].quantity) === 1 ? same[0].key : null;
}

@Injectable()
export class CoveragesService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly notifications: NotificationsService,
    private readonly settlements: SettlementsService,
    private readonly storage: StorageService,
    // The same registration the collectors read: a platform with no provider that can read a post is a fact about
    // the deployment, and the archive read says so rather than implying a copy is on its way.
    private readonly providers: ProviderRegistryService,
  ) {}

  /** Influencer submits coverage after the visit is checked in. */
  async submit(influencerId: string, invitationId: string, input: z.infer<typeof submitSchema>) {
    const [invitation] = await this.db
      .select()
      .from(schema.invitations)
      .where(and(eq(schema.invitations.id, invitationId), eq(schema.invitations.influencerId, influencerId)));
    if (!invitation) throw new NotFoundException('Invitation not found');
    if (!['CHECKED_IN', 'CONTENT_SUBMITTED'].includes(invitation.executionStatus)) {
      throw new ForbiddenException('Coverage can be submitted after check-in');
    }
    if (invitation.executionStatus === 'CHECKED_IN') {
      assertExecutionTransition('CHECKED_IN', 'CONTENT_SUBMITTED');
      await this.db
        .update(schema.invitations)
        .set({ executionStatus: 'CONTENT_SUBMITTED', updatedAt: new Date() })
        .where(eq(schema.invitations.id, invitationId));
    }
    // The invitation says what it asked for; a coverage has to answer one of those. Without this check a
    // campaign that asked for a Reel and three Stories would accept a Post and read as complete, and the
    // publish gate would count it. Invitations written before the field existed carry null, and for them the
    // coverage's own key stays the answer, which is exactly what those rows already meant.
    //
    // A coverage that names no key answers the invitation's only deliverable of its platform and format; one
    // that names none and has no single counterpart keeps `PLATFORM:FORMAT`, which is refused below unless the
    // invitation asked for exactly that.
    const deliverableKey =
      input.deliverableKey?.trim() ||
      matchSlot(invitation.deliverables ?? null, input.platform, input.format) ||
      `${input.platform}:${input.format}`;
    const slots = deliverableSlots(invitation.deliverables ?? null);
    if (slots && !slots.includes(deliverableKey)) {
      throw new BadRequestException(
        `This invitation asked for ${slots.join(', ')}, and ${deliverableKey} is not one of them`,
      );
    }
    // A resubmission replaces the row it answers. Only a row the brand sent back can be replaced: a
    // pending row is still being read, and an approved deliverable is finished.
    const [previous] = await this.db
      .select({ id: schema.coverages.id, status: schema.coverages.status })
      .from(schema.coverages)
      .where(and(eq(schema.coverages.invitationId, invitationId), eq(schema.coverages.deliverableKey, deliverableKey)))
      .orderBy(desc(schema.coverages.createdAt), desc(schema.coverages.id))
      .limit(1);
    if (previous && !['REVISION_REQUESTED', 'REJECTED'].includes(previous.status)) {
      throw new ConflictException(
        previous.status === 'APPROVED'
          ? 'This deliverable is already approved'
          : 'This deliverable is still being reviewed',
      );
    }
    const [coverage] = await this.db
      .insert(schema.coverages)
      .values({
        invitationId,
        platform: input.platform,
        format: input.format,
        deliverableKey,
        supersedesId: previous?.id ?? null,
        url: input.url,
        mediaKey: input.mediaKey,
      })
      .returning();
    // Written where the submission committed, best effort: see NotificationsService.emit.
    await this.notifications.emit(this.db, await coverageSubmittedRows(this.db, invitationId, coverage.id));
    return coverage;
  }

  /**
   * Where she puts one file of a coverage.
   *
   * The invitation has to be hers and past check-in, exactly as a submission does: a presigned URL handed out
   * before the visit happened would be a way around the rule that coverage follows the visit.
   */
  /**
   * The invitation a coverage file may be uploaded against, checked once for both doors.
   *
   * A file arrives two ways: a presigned ticket the client PUTs to, or bytes posted to the API for a
   * client that cannot PUT to the bucket. Both are gated here, so neither door is the soft one.
   */
  private async uploadableInvitation(influencerId: string, invitationId: string) {
    const [invitation] = await this.db
      .select({ id: schema.invitations.id, executionStatus: schema.invitations.executionStatus })
      .from(schema.invitations)
      .where(and(eq(schema.invitations.id, invitationId), eq(schema.invitations.influencerId, influencerId)));
    if (!invitation) throw new NotFoundException('Invitation not found');
    if (!['CHECKED_IN', 'CONTENT_SUBMITTED'].includes(invitation.executionStatus)) {
      throw new ForbiddenException('Coverage can be submitted after check-in');
    }
    return invitation;
  }

  async presignMedia(influencerId: string, invitationId: string, input: { contentType: string; byteSize: number }) {
    await this.uploadableInvitation(influencerId, invitationId);
    return this.storage.uploadForCoverage(invitationId, input);
  }

  /**
   * The bytes themselves, for the web app.
   *
   * The browser cannot use the ticket: the private bucket has no CORS rule, so a PUT from the app's
   * origin is refused before it is sent. The API holds the object credential, so the file is posted here
   * and the server writes it. Same gate as the ticket, same allowlist and ceiling, same sentences.
   */
  async uploadMediaObject(influencerId: string, invitationId: string, input: { contentType: string; bytes: Buffer }) {
    await this.uploadableInvitation(influencerId, invitationId);
    return this.storage.putForInfluencerCoverage(invitationId, input);
  }

  /** A signed link to her own coverage file. The row has to be hers; the key alone is not a permission. */
  async mediaUrlForInfluencer(influencerId: string, coverageId: string) {
    const [row] = await this.db
      .select({ mediaKey: schema.coverages.mediaKey, invitationId: schema.coverages.invitationId })
      .from(schema.coverages)
      .innerJoin(schema.invitations, eq(schema.invitations.id, schema.coverages.invitationId))
      .where(and(eq(schema.coverages.id, coverageId), eq(schema.invitations.influencerId, influencerId)));
    if (!row) throw new NotFoundException('Coverage not found');
    if (!row.mediaKey) throw new NotFoundException({ code: 'COVERAGE_HAS_NO_MEDIA', message: 'التسليم ده رابط منشور، مش ملف مرفوع.' });
    return this.storage.downloadForCoverage(row.invitationId, row.mediaKey);
  }

  /** The same link for the brand reviewing it: a brand may read the media of its own campaigns only. */
  async mediaUrlForBrand(ctx: BrandContext, coverageId: string) {
    const [row] = await this.db
      .select({ mediaKey: schema.coverages.mediaKey, invitationId: schema.coverages.invitationId })
      .from(schema.coverages)
      .innerJoin(schema.invitations, eq(schema.invitations.id, schema.coverages.invitationId))
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(and(eq(schema.coverages.id, coverageId), eq(schema.campaigns.brandId, ctx.brandId)));
    if (!row) throw new NotFoundException('Coverage not found');
    if (!row.mediaKey) throw new NotFoundException({ code: 'COVERAGE_HAS_NO_MEDIA', message: 'التسليم ده رابط منشور، مش ملف مرفوع.' });
    return this.storage.downloadForCoverage(row.invitationId, row.mediaKey);
  }

  /**
   * The archive of one coverage: its state, its snapshot, and a signed link per stored media file (items 26-31).
   *
   * The snapshot is returned as the platform published it, because that is the copy a person is meant to read after
   * the post is gone: the caption, the tags, the mentions, the links and the times. Each media item keeps the
   * platform's own URL beside the key our copy lives under, so a reader can tell "we kept this" from "we only know
   * where it was" - and the links are signed per request, five minutes, never a public path.
   *
   * `note` is why the archive is not finished when it is not: a coverage whose media never arrived has to say so
   * rather than look like one nobody tried.
   */
  async archiveOf(coverageId: string) {
    const [row] = await this.db
      .select({
        id: schema.coverages.id,
        platform: schema.coverages.platform,
        status: schema.coverages.mediaArchiveStatus,
        archivedAt: schema.coverages.archivedAt,
        attemptedAt: schema.coverages.archiveAttemptedAt,
        note: schema.coverages.archiveNote,
        deleted: schema.coverages.isDeletedOnPlatform,
        deletedAt: schema.coverages.deletedDetectedAt,
        snapshot: schema.coverages.archivedSnapshot,
      })
      .from(schema.coverages)
      .where(eq(schema.coverages.id, coverageId));
    if (!row) throw new NotFoundException('Coverage not found');
    const snapshot = (row.snapshot ?? null) as ArchivedPostSnapshot | null;
    const stored = (snapshot?.media ?? []).filter((item) => item.key);
    const media = await Promise.all(
      stored.map(async (item) => ({
        type: item.type,
        ...(await this.storage.downloadArchivedCoverageMedia(coverageId, item.key as string)),
      })),
    );
    return {
      coverageId,
      // `status` is the column; `state` is what a screen reads. They differ only where the column cannot know: a
      // coverage nobody has archived on a platform no provider serves.
      status: row.status,
      state: archiveStateFor(row.status, this.providers.providersFor(row.platform, 'POST_CONTENT').length > 0),
      archivedAt: row.archivedAt,
      attemptedAt: row.attemptedAt,
      note: row.note,
      deleted: row.deleted,
      deletedAt: row.deletedAt,
      snapshot,
      media,
    };
  }

  /**
   * One coverage's counters day by day, with the change between each day and the one before it (items 36 and 40).
   *
   * The stored rows are the readings; the change is computed here rather than stored, so a corrected reading
   * corrects every difference below it instead of leaving a figure that was true of the old numbers. A day nobody
   * read is absent from the series rather than present as zero, and `daysSincePrevious` says when a point covers more
   * than one day so a reader can see the gap instead of dividing by it.
   */
  async dailySeries(coverageId: string, days = 30) {
    // The operating zone's day, not UTC's: these rows are written on that day by the counters read, and a window
    // computed in UTC would start a day late every night between midnight and 02:00 Cairo (utc-day-guard.spec.ts).
    const from = operatingDayAgo(days - 1);
    const rows = await this.db
      .select({
        day: schema.coverageDailyMetrics.day,
        views: schema.coverageDailyMetrics.views,
        likes: schema.coverageDailyMetrics.likes,
        comments: schema.coverageDailyMetrics.comments,
        shares: schema.coverageDailyMetrics.shares,
        saves: schema.coverageDailyMetrics.saves,
      })
      .from(schema.coverageDailyMetrics)
      .where(and(eq(schema.coverageDailyMetrics.coverageId, coverageId), gte(schema.coverageDailyMetrics.day, from)))
      .orderBy(asc(schema.coverageDailyMetrics.day));
    return dailyDeltas(rows as DailyPoint[]);
  }

  /** The archive of a coverage on one of this brand's campaigns. The key alone is not a permission. */
  async archiveForBrand(ctx: BrandContext, coverageId: string) {
    await this.assertBrandCoverage(ctx.brandId, coverageId);
    return this.archiveOf(coverageId);
  }

  /** The same read for the person whose post it is. */
  async archiveForInfluencer(influencerId: string, coverageId: string) {
    const [row] = await this.db
      .select({ id: schema.coverages.id })
      .from(schema.coverages)
      .innerJoin(schema.invitations, eq(schema.invitations.id, schema.coverages.invitationId))
      .where(and(eq(schema.coverages.id, coverageId), eq(schema.invitations.influencerId, influencerId)));
    if (!row) throw new NotFoundException('Coverage not found');
    return this.archiveOf(coverageId);
  }

  /** Brand review of a coverage. A revision request or rejection must say why. */
  async review(ctx: BrandContext, coverageId: string, input: ReviewInput, decidedByUserId?: string) {
    return this.decide(coverageId, input, { brandId: ctx.brandId, kind: 'BRAND', reviewerId: decidedByUserId });
  }


  /**
   * The comment thread on one deliverable, oldest first.
   *
   * Separate from `feedback` on purpose: feedback is the brand's decision note and is replaced every
   * time the deliverable is reviewed, while a comment only ever gets added. The design's إضافة تعليق
   * on a revision-requested card is this, and it must work without moving the status.
   */
  async comments(ctx: BrandContext, coverageId: string) {
    await this.assertBrandCoverage(ctx.brandId, coverageId);
    const rows = await this.db
      .select({
        id: schema.coverageComments.id,
        coverageId: schema.coverageComments.coverageId,
        body: schema.coverageComments.body,
        authorKind: schema.coverageComments.authorKind,
        authorName: schema.coverageComments.authorName,
        createdAt: schema.coverageComments.createdAt,
      })
      .from(schema.coverageComments)
      .where(eq(schema.coverageComments.coverageId, coverageId))
      .orderBy(asc(schema.coverageComments.createdAt), asc(schema.coverageComments.id));
    return rows;
  }

  /** Append a brand comment. Nothing about the coverage changes: not its status, not its reviewer. */
  async addComment(
    ctx: BrandContext,
    coverageId: string,
    input: { body: string },
    userId?: string,
  ) {
    await this.assertBrandCoverage(ctx.brandId, coverageId);
    const parsed = coverageCommentSchema.safeParse(input);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues[0]?.message ?? 'Invalid comment');
    // The name is stored as it reads now: a thread must not rewrite itself when somebody renames.
    const [author] = userId
      ? await this.db.select({ fullName: schema.users.fullName }).from(schema.users).where(eq(schema.users.id, userId))
      : [];
    const [row] = await this.db
      .insert(schema.coverageComments)
      .values({
        coverageId,
        authorKind: 'BRAND',
        authorUserId: userId ?? null,
        authorName: author?.fullName ?? 'البراند',
        body: parsed.data.body,
      })
      .returning();
    return {
      id: row.id,
      coverageId: row.coverageId,
      body: row.body,
      authorKind: row.authorKind,
      authorName: row.authorName,
      createdAt: row.createdAt,
    };
  }

  /** A brand reads and writes only its own campaign's coverages; anything else is not found. */
  private async assertBrandCoverage(brandId: string, coverageId: string) {
    const [row] = await this.db
      .select({ brandId: schema.campaigns.brandId })
      .from(schema.coverages)
      .innerJoin(schema.invitations, eq(schema.invitations.id, schema.coverages.invitationId))
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(eq(schema.coverages.id, coverageId));
    if (!row || row.brandId !== brandId) throw new NotFoundException('Coverage not found');
  }

  /**
   * The platform's decision over the same coverage, through the same method.
   *
   * It has to be the same method rather than a second one: the superseded-row guard and the chain that
   * completes the invitation ARE the decision, and a platform path that skipped them left a campaign
   * unadvanced with nobody able to see why. The platform keeps the override; it stops being a
   * different piece of code.
   *
   * Who decided is two facts: `deciderKind` (BRAND or PLATFORM) and `reviewedBy`, the person when the
   * request carried one. The kind is never inferred from whether an id happens to be present.
   */
  async reviewAsPlatform(coverageId: string, input: ReviewInput, reviewerId: string) {
    return this.decide(coverageId, input, { kind: 'PLATFORM', reviewerId });
  }

  private async decide(
    coverageId: string,
    input: ReviewInput,
    who: { brandId?: string; kind: 'BRAND' | 'PLATFORM'; reviewerId?: string },
  ) {
    const [row] = await this.db
      .select({
        id: schema.coverages.id,
        status: schema.coverages.status,
        brandId: schema.campaigns.brandId,
        invitationId: schema.coverages.invitationId,
      })
      .from(schema.coverages)
      .innerJoin(schema.invitations, eq(schema.invitations.id, schema.coverages.invitationId))
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(eq(schema.coverages.id, coverageId));
    if (!row) throw new NotFoundException('Coverage not found');
    // A brand decides only its own campaign's coverage; the platform's override decides any of them.
    if (who.brandId && row.brandId !== who.brandId) throw new NotFoundException('Coverage not found');
    // A row a resubmission replaced is history: deciding it would change nothing, and letting it read
    // as the current row would put two answers on one deliverable.
    const [successor] = await this.db
      .select({ id: schema.coverages.id })
      .from(schema.coverages)
      .where(eq(schema.coverages.supersedesId, coverageId))
      .limit(1);
    if (successor) throw new ConflictException('This coverage was replaced by a resubmission');
    // Validated here rather than only at the controller: the platform path had its own schema, so a
    // rule enforced at one door was not a rule. A rejection without a reason is refused on both paths.
    // After the row lookup on purpose: a coverage that does not exist answers 404 whatever the body says.
    const parsed = reviewSchema.safeParse(input);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues[0]?.message ?? 'Invalid decision');
    input = parsed.data;
    if (row.status === input.status) throw new BadRequestException(`Coverage is already ${input.status}`);
    const [updated] = await this.db
      .update(schema.coverages)
      .set({
        status: input.status,
        feedback: input.feedback ?? null,
        reviewedAt: new Date(),
        deciderKind: who.kind,
        reviewedBy: who.reviewerId ?? null,
      })
      .where(eq(schema.coverages.id, coverageId))
      .returning();
    // The coverage decision is the one that releases payment for a deliverable, so it is in the trail
    // with the state it moved from and to, on whichever side decided it.
    const [brand] = await this.db
      .select({ organizationId: schema.brands.organizationId })
      .from(schema.brands)
      .where(eq(schema.brands.id, row.brandId));
    await recordAudit(this.db, {
      scope: who.kind === 'PLATFORM' ? 'PLATFORM' : 'BRAND',
      organizationId: who.kind === 'PLATFORM' ? null : (brand?.organizationId ?? null),
      actorUserId: who.reviewerId ?? null,
      action: input.status === 'APPROVED' ? 'COVERAGE_APPROVED' : input.status === 'REJECTED' ? 'COVERAGE_REJECTED' : 'COVERAGE_REVISION_REQUESTED',
      subjectKind: 'COVERAGE',
      subjectId: coverageId,
      from: { status: row.status },
      to: { status: input.status },
      metadata: { invitationId: row.invitationId, feedback: input.feedback ?? null },
    });
    // A rejection or a revision request takes back money the coverage had released: the settlement behind
    // this invitation goes back to accrued and says why, in the sentence the person reads. Approving is
    // handled below, where the last approved coverage is what moves it to payable.
    if (input.status !== 'APPROVED') {
      await this.settlements.markUnpayable(
        this.db as unknown as Db,
        row.invitationId,
        input.feedback?.trim() ||
          (input.status === 'REJECTED'
            ? 'التغطية اترفضت، فالمستحق رجع غير قابل للصرف. راجعي الملاحظات وارفعي تغطية جديدة.'
            : 'التغطية رجعت للتعديل، فالمستحق مش قابل للصرف لحد ما تتقبل.'),
      );
    }
    await this.publishIfEveryCoverageApproved(row.invitationId);
    await this.notifications.emit(this.db, await coverageReviewedRows(this.db, coverageId, input.status));
    return updated;
  }

  /**
   * Content review is the last decision the brand makes on an invitation: once every coverage on
   * it is approved there is nothing left to decide, so the execution moves to CONTENT_APPROVED. The
   * approval of the last coverage is what triggers it, so the chain does not depend on a worker
   * running or on anyone remembering to press something else.
   */
  private async publishIfEveryCoverageApproved(invitationId: string) {
    const rows = await this.db
      .select({
        id: schema.coverages.id,
        status: schema.coverages.status,
        supersedesId: schema.coverages.supersedesId,
        deliverableKey: schema.coverages.deliverableKey,
      })
      .from(schema.coverages)
      .where(eq(schema.coverages.invitationId, invitationId));
    // Only the newest row per deliverable decides. A row that a resubmission replaced is history, so a
    // rejection it carried can no longer hold the invitation back, while a rejection nobody answered
    // still does.
    const replaced = new Set(rows.map((row) => row.supersedesId).filter((id): id is string => Boolean(id)));
    const current = rows.filter((row) => !replaced.has(row.id));
    if (!current.length || current.some((row) => row.status !== 'APPROVED')) return;
    const [invitation] = await this.db
      .select({ executionStatus: schema.invitations.executionStatus, deliverables: schema.invitations.deliverables })
      .from(schema.invitations)
      .where(eq(schema.invitations.id, invitationId));
    if (invitation?.executionStatus !== 'CONTENT_SUBMITTED') return;
    // Every slot the invitation asked for, not merely every row that happens to exist: a campaign that asked
    // for three Stories does not close on one, and the rows that are approved have to cover the whole ask.
    const slots = deliverableSlots(invitation.deliverables ?? null);
    if (slots) {
      const approved = new Set(current.filter((row) => row.status === 'APPROVED').map((row) => row.deliverableKey));
      if (!slots.every((slot) => approved.has(slot))) return;
    }
    assertExecutionTransition('CONTENT_SUBMITTED', 'CONTENT_APPROVED');
    // Approving the content is what releases the money, so the execution change and the settlement's move
    // to PAYABLE land in one transaction: a payable row behind no approval would be money released by a
    // state nobody wrote, and an approval that never moved the row would leave her owed work unpaid.
    await this.db.transaction(async (tx) => {
      await tx
        .update(schema.invitations)
        .set({ executionStatus: 'CONTENT_APPROVED', updatedAt: new Date() })
        .where(eq(schema.invitations.id, invitationId));
      await this.settlements.markPayable(tx as unknown as Db, invitationId);
    });
  }

  /**
   * The rows behind the queue, optionally narrowed to one status and one campaign.
   *
   * The campaign filter exists so a brand can reach this queue from the campaign it is looking at,
   * instead of hunting the whole brand's coverages for the rows that belong to it.
   */
  private hubFilters(
    ctx: BrandContext,
    status?: 'PENDING' | 'APPROVED' | 'REVISION_REQUESTED' | 'REJECTED',
    campaignId?: string,
    platform?: CoveragePlatform,
  ): SQL[] {
    const filters: SQL[] = [eq(schema.campaigns.brandId, ctx.brandId)];
    if (status) filters.push(eq(schema.coverages.status, status));
    if (campaignId) filters.push(eq(schema.campaigns.id, campaignId));
    if (platform) filters.push(eq(schema.coverages.platform, platform));
    return filters;
  }

  /** The columns the queue shows: who, which campaign, what was published. */
  private hubRows(filters: SQL[]) {
    return this.db
      .select({
        id: schema.coverages.id,
        status: schema.coverages.status,
        platform: schema.coverages.platform,
        format: schema.coverages.format,
        deliverableKey: schema.coverages.deliverableKey,
        supersedesId: schema.coverages.supersedesId,
        // Whether a resubmission replaced this row. Read from the other rows, not stored, so a row
        // cannot claim to be current after something superseded it.
        superseded: sql<boolean>`exists (select 1 from coverages c2 where c2.supersedes_id = coverages.id)`,
        url: schema.coverages.url,
        feedback: schema.coverages.feedback,
        // The post's counters travel with the row they belong to, so the card reads one record.
        views: schema.coverages.views,
        likes: schema.coverages.likes,
        comments: schema.coverages.comments,
        metricsReadAt: schema.coverages.metricsReadAt,
        metricsNote: schema.coverages.metricsNote,
        // The two counters the engagement contract carries and the table never had, and the archive's own state
        // (WORK.md items 26-31). The card reads one record, so what the archive did travels with the row it is
        // about: NOT_ARCHIVED is "nobody has tried", FAILED is "it was tried and it did not work", and a deleted
        // post says so rather than disappearing from a list that is reporting on it.
        shares: schema.coverages.shares,
        saves: schema.coverages.saves,
        mediaArchiveStatus: schema.coverages.mediaArchiveStatus,
        archivedAt: schema.coverages.archivedAt,
        archiveNote: schema.coverages.archiveNote,
        isDeletedOnPlatform: schema.coverages.isDeletedOnPlatform,
        deletedDetectedAt: schema.coverages.deletedDetectedAt,
        createdAt: schema.coverages.createdAt,
        invitationId: schema.coverages.invitationId,
        campaignId: schema.campaigns.id,
        campaignName: schema.campaigns.name,
        influencerId: schema.influencers.id,
        influencerName: schema.influencers.displayName,
      })
      .from(schema.coverages)
      .innerJoin(schema.invitations, eq(schema.invitations.id, schema.coverages.invitationId))
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .innerJoin(schema.influencers, eq(schema.influencers.id, schema.invitations.influencerId))
      .where(and(...filters));
  }

  /**
   * One page of the queue, with the count the filter matches rather than the count of rows returned.
   *
   * The coverage screen and the campaign report's table both read this: a list that loads as the
   * reader scrolls needs the total up front and a bounded payload, so it asks for one page at a time
   * and gets the count the filter matches beside it.
   */
  async hubPage(
    ctx: BrandContext,
    query: {
      page: number;
      pageSize: number;
      status?: 'PENDING' | 'APPROVED' | 'REVISION_REQUESTED' | 'REJECTED';
      campaignId?: string;
      platform?: CoveragePlatform;
    },
  ) {
    const { page, pageSize, status, campaignId, platform } = query;
    const filters = this.hubFilters(ctx, status, campaignId, platform);
    const [counted] = await this.db
      .select({ total: sql<number>`count(*)::int` })
      .from(schema.coverages)
      .innerJoin(schema.invitations, eq(schema.invitations.id, schema.coverages.invitationId))
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .innerJoin(schema.influencers, eq(schema.influencers.id, schema.invitations.influencerId))
      .where(and(...filters));
    // The order has to be total, not just by time: rows written in the same instant would otherwise
    // be free to come back in a different order on each page, and a reader paging through would see
    // one row twice and miss another. Every other paged list here breaks ties on the id the same way.
    const items = await this.hubRows(filters)
      .orderBy(desc(schema.coverages.createdAt), desc(schema.coverages.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize);
    const facetRows = await this.db
      .select({ platform: schema.coverages.platform, count: sql<number>`count(*)::int` })
      .from(schema.coverages)
      .innerJoin(schema.invitations, eq(schema.invitations.id, schema.coverages.invitationId))
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(and(...this.hubFilters(ctx, status, campaignId)))
      .groupBy(schema.coverages.platform);
    const facets = facetRows.map((row) => ({ platform: row.platform, count: Number(row.count) }));
    const [reviewDuration, reviewEstimate] = await Promise.all([
      this.reviewDuration(ctx, campaignId, platform),
      this.reviewEstimate(ctx, campaignId, platform),
    ]);
    return { items, total: Number(counted?.total ?? 0), page, pageSize, facets, reviewDuration, reviewEstimate };
  }

  /**
   * How long a review takes, over the window the screen prints.
   *
   * Measured from when the coverage was submitted to when it was decided, and counted by **review time**: a row
   * submitted six weeks ago and reviewed yesterday belongs to this window, and a row submitted yesterday and not
   * reviewed yet belongs to none. Measuring by submission would count work nobody has looked at and miss the work
   * that was just done.
   *
   * The status filter is deliberately not applied - the number is about how fast the queue moves, not about the
   * slice of it on screen - but the campaign and platform filters are, so the figure describes the queue the reader
   * has narrowed to.
   *
   * Nothing reviewed in the window is `averageHours: null` with `reviewed: 0`, which is the answer: a zero would
   * read as "instant" and a number invented from older rows would be a figure for a period that was asked about
   * and had none.
   */
  async reviewDuration(ctx: BrandContext, campaignId?: string, platform?: CoveragePlatform, windowDays = 30) {
    const from = new Date(Date.now() - windowDays * 86_400_000);
    const [row] = await this.db
      .select({
        reviewed: sql<number>`count(*)::int`,
        averageHours: sql<number | null>`avg(extract(epoch from (${schema.coverages.reviewedAt} - ${schema.coverages.createdAt})) / 3600.0)`,
      })
      .from(schema.coverages)
      .innerJoin(schema.invitations, eq(schema.invitations.id, schema.coverages.invitationId))
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(
        and(
          ...this.hubFilters(ctx, undefined, campaignId, platform),
          isNotNull(schema.coverages.reviewedAt),
          gte(schema.coverages.reviewedAt, from),
        ),
      );
    const reviewed = Number(row?.reviewed ?? 0);
    const average = row?.averageHours === null || row?.averageHours === undefined ? null : Number(row.averageHours);
    return { windowDays, reviewed, averageHours: reviewed === 0 || average === null ? null : Math.round(average * 100) / 100 };
  }

  /**
   * «متوسط وقت المراجعة» as the coverage card states it: how long this brand's reviews actually take.
   *
   * What counts as a sample: a coverage that reached a decision - approved, or rejected with a reason - inside the
   * window, measured from when it was submitted to when it was decided. A submission still waiting is not a sample:
   * counting it would pull the average toward whatever has been sitting longest, which is a fact about the queue and
   * not about how long a review takes. A revision request is not the end of a review either, so it is not counted;
   * the work it sends back will be decided later and counted then.
   *
   * Whose reviews: this brand's own, because the reviewer is the brand and its queue is what the card describes. Only
   * when the brand has fewer than the floor does the figure widen to every brand on the platform - and it says so in
   * `basis`, because a number that quietly changed whose reviews it averages is worse than no number. Below the floor
   * on both, `averageMinutes` is null and `samples` carries the count it rests on: a single review dressed as an
   * average is the same lie as an invented figure.
   */
  async reviewEstimate(ctx: BrandContext, campaignId?: string, platform?: CoveragePlatform, windowDays = 30) {
    const from = new Date(Date.now() - windowDays * 86_400_000);
    const decided = and(
      inArray(schema.coverages.status, ['APPROVED', 'REJECTED']),
      isNotNull(schema.coverages.reviewedAt),
      gte(schema.coverages.reviewedAt, from),
    );
    const averageMinutes = sql<number | null>`avg(extract(epoch from (${schema.coverages.reviewedAt} - ${schema.coverages.createdAt})) / 60.0)`;
    const [brandRow] = await this.db
      .select({ samples: sql<number>`count(*)::int`, averageMinutes })
      .from(schema.coverages)
      .innerJoin(schema.invitations, eq(schema.invitations.id, schema.coverages.invitationId))
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(and(...this.hubFilters(ctx, undefined, campaignId, platform), decided));
    const brandSamples = Number(brandRow?.samples ?? 0);
    const round = (value: number | string | null | undefined) =>
      value === null || value === undefined ? null : Math.round(Number(value) * 10) / 10;
    if (brandSamples >= REVIEW_ESTIMATE_FLOOR_SAMPLES) {
      return { basis: 'brand' as const, windowDays, samples: brandSamples, averageMinutes: round(brandRow?.averageMinutes) };
    }
    // The brand's own queue is too thin to answer with. Every brand on the platform is the wider reading, and
    // `basis` says which one this is.
    const [platformRow] = await this.db
      .select({ samples: sql<number>`count(*)::int`, averageMinutes })
      .from(schema.coverages)
      .where(and(...(platform ? [eq(schema.coverages.platform, platform)] : []), decided));
    const platformSamples = Number(platformRow?.samples ?? 0);
    if (platformSamples >= REVIEW_ESTIMATE_FLOOR_SAMPLES) {
      return { basis: 'platform' as const, windowDays, samples: platformSamples, averageMinutes: round(platformRow?.averageMinutes) };
    }
    return { basis: 'brand' as const, windowDays, samples: brandSamples, averageMinutes: null };
  }

  async listForInvitation(influencerId: string, invitationId: string) {
    const [invitation] = await this.db
      .select({ id: schema.invitations.id })
      .from(schema.invitations)
      .where(and(eq(schema.invitations.id, invitationId), eq(schema.invitations.influencerId, influencerId)));
    if (!invitation) throw new NotFoundException('Invitation not found');
    return this.db.select().from(schema.coverages).where(eq(schema.coverages.invitationId, invitationId));
  }
}
