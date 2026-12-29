import { Inject, Injectable } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';

/**
 * The message store, and the shape of a WhatsApp message read out of the library's payload.
 *
 * The store is deliberately dumb: it writes what the socket saw, and it writes it once. Everything that
 * decides what a message means - which jid is a conversation, what counts as words, which payloads are not
 * messages at all - lives in the pure functions below, because those are the rules worth testing without a
 * phone, and a rule buried in an event handler is a rule nobody can point at later.
 */

/** A message as the library hands it over, narrowed to the fields this file reads. */
export type WhatsAppIncomingMessage = {
  key?: {
    id?: string | null;
    remoteJid?: string | null;
    fromMe?: boolean | null;
    /** Present in a group: the person, where remoteJid is the group. */
    participant?: string | null;
  } | null;
  pushName?: string | null;
  /** Seconds since the epoch, as a number or the library's Long. */
  messageTimestamp?: number | { toNumber?: () => number } | null;
  message?: Record<string, unknown> | null;
};


/** One conversation as the console lists it: the last thing said, and how much is behind it. */
export type WhatsAppConversationRow = {
  conversationJid: string;
  /** The name WhatsApp gave the other side, when it gave one; the console falls back to the number. */
  displayName: string | null;
  lastBody: string;
  lastAt: Date;
  lastDirection: 'INBOUND' | 'OUTBOUND';
  messageCount: number;
  /**
   * How many inbound messages arrived after the last message the platform sent.
   *
   * This is what the console can honestly draw as "needs an answer": it is derived from the messages themselves,
   * with no read marker anywhere in the schema. It is deliberately not called unread - a badge that means "since
   * the operator last opened this thread" needs a per-operator read marker, which does not exist yet.
   */
  awaitingReply: number;
};

export type WhatsAppMessageStatus =
  | 'FAILED'
  | 'NOT_RECORDED'
  | 'RECEIVED'
  | 'PENDING'
  | 'SENT'
  | 'DELIVERED'
  | 'READ';

/**
 * The order WhatsApp moves a message through, and the reason an acknowledgement is applied rather than
 * assigned.
 *
 * Acks arrive out of order - a DELIVERY_ACK after a READ on a phone that was offline, a SERVER_ACK replayed
 * by a reconnect - and a record that took the last event it saw would walk backwards from "read" to "sent",
 * which is a worse lie than not knowing. FAILED, RECEIVED and NOT_RECORDED sit at the bottom: an
 * acknowledgement may lift them, and none of them may overwrite progress that was already reported.
 */
const STATUS_RANK: Record<WhatsAppMessageStatus, number> = {
  FAILED: 0,
  NOT_RECORDED: 0,
  RECEIVED: 0,
  PENDING: 1,
  SENT: 2,
  DELIVERED: 3,
  READ: 4,
};

/** Whether an acknowledgement should replace what the row already says. */
export function statusMovesForward(from: WhatsAppMessageStatus, to: WhatsAppMessageStatus): boolean {
  return STATUS_RANK[to] > STATUS_RANK[from];
}

/**
 * WhatsApp's numeric acknowledgement, in our words.
 *
 * The library reports 0 for a failure, 1 pending, 2 the server's ack, 3 the handset's, 4 read and 5 played
 * (a voice note). Anything else is a state we do not know how to name, and naming it anyway would be
 * inventing a fact - so it answers null and the caller keeps what it has.
 */
export function deliveryStatusFromProvider(status: number | null | undefined): WhatsAppMessageStatus | null {
  switch (status) {
    case 0:
      return 'FAILED';
    case 1:
      return 'PENDING';
    case 2:
      return 'SENT';
    case 3:
      return 'DELIVERED';
    case 4:
    case 5:
      return 'READ';
    default:
      return null;
  }
}

/** What the store knows how to write. Nothing here decides whether the message is worth keeping. */
export type WhatsAppMessageRow = {
  lineNumber: string;
  conversationJid: string;
  providerMessageId: string;
  direction: 'INBOUND' | 'OUTBOUND';
  /** The console sent it, or it came off the line - which includes the owner typing on their own phone. */
  source: 'PLATFORM' | 'LINE' | 'NOT_RECORDED';
  /** How far it got. A message we received is RECEIVED: its delivery is not ours to report. */
  deliveryStatus: WhatsAppMessageStatus;
  senderJid: string | null;
  senderName: string | null;
  body: string;
  mediaKind: string | null;
  mediaMime: string | null;
  mediaName: string | null;
  mediaCaption: string | null;
  sentAt: Date;
};

/**
 * Payloads that are traffic, not conversation.
 *
 * A status broadcast and a channel post are both one-to-many: nobody is talking to the platform, and a
 * conversation list that carried them would show a person threads they cannot answer. Protocol messages
 * are the library's own bookkeeping (key exchange, receipts, edits) and a receipt is not a sentence.
 */
/** An edit as WhatsApp hands it over: the protocol message that carries the new text. */
export type WhatsAppEdit = {
  providerMessageId: string;
  body: string;
  caption: string | null;
  editedAt: Date;
};

/**
 * The edit a `messages.update` entry carries, or null when the entry is not an edit.
 *
 * The library reports an edit as a protocol message whose `editedMessage` is the message as it now reads. Two
 * envelopes are refused here rather than guessed at: one with no key (there is no message it could belong to)
 * and one carrying nothing at all. Everything else becomes a row, including an edit for a message this
 * deployment never stored - see `recordEdit`.
 */
export function editIn(update: Record<string, unknown> | null | undefined): WhatsAppEdit | null {
  const message = update?.message as Record<string, unknown> | null | undefined;
  const protocol = message?.protocolMessage as
    | { key?: { id?: string | null } | null; editedMessage?: Record<string, unknown> | null; timestampMs?: number | string | null }
    | null
    | undefined;
  const edited = protocol?.editedMessage;
  const providerMessageId = protocol?.key?.id;
  if (!edited || typeof providerMessageId !== 'string' || providerMessageId.length === 0) return null;
  if (Object.keys(edited).length === 0) return null;
  // An edit that removed every word is a real edit and is stored as an empty body: the message now says
  // nothing, and a row that kept the old text because the new one was empty would be the overwrite this change
  // exists to prevent.
  const raw = protocol?.timestampMs;
  const millis = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN;
  return {
    providerMessageId,
    body: wordsIn(edited),
    caption: mediaIn(edited)?.caption ?? null,
    editedAt: Number.isFinite(millis) && millis > 0 ? new Date(millis) : new Date(),
  };
}

/** A revoke as WhatsApp hands it over: the message somebody took back. */
export type WhatsAppRevoke = {
  providerMessageId: string;
  revokedAt: Date;
  revokedBy: 'SENDER' | 'PLATFORM';
};

/**
 * The revoke a `messages.update` entry carries, or null when the entry is not one.
 *
 * A revoke is a protocol message of type 0 whose key names the message that was taken back; an edit is the same
 * envelope with a different type and the new text inside, so the two are told apart by the type and by whether
 * an edited message is present. Only the sender can revoke in WhatsApp today, and the value says so rather than
 * guessing at a console action that has no route yet.
 */
export function revokeIn(update: Record<string, unknown> | null | undefined): WhatsAppRevoke | null {
  const message = update?.message as Record<string, unknown> | null | undefined;
  const protocol = message?.protocolMessage as
    | { key?: { id?: string | null } | null; type?: number | string | null; editedMessage?: unknown; timestampMs?: number | string | null }
    | null
    | undefined;
  if (!protocol || protocol.editedMessage) return null;
  // 0 is REVOKE. The library sends it as a number; a string of the same value is accepted so a payload that
  // named the type instead of numbering it is not silently dropped.
  if (protocol.type !== 0 && protocol.type !== 'REVOKE') return null;
  const providerMessageId = protocol.key?.id;
  if (typeof providerMessageId !== 'string' || providerMessageId.length === 0) return null;
  const raw = protocol.timestampMs;
  const millis = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN;
  return {
    providerMessageId,
    revokedAt: Number.isFinite(millis) && millis > 0 ? new Date(millis) : new Date(),
    revokedBy: 'SENDER',
  };
}

const NOT_A_CONVERSATION = ['@broadcast', '@newsletter'];

/** The words a payload carries, in the order a payload usually names them. */
function wordsIn(message: Record<string, unknown>): string {
  const conversation = message.conversation;
  if (typeof conversation === 'string' && conversation.length > 0) return conversation;
  // A reply or a formatted message arrives as extendedTextMessage, whose words are `text`; a photo or a file
  // carries them as `caption`. Reading one field for both is how a quoted reply becomes an empty row.
  const extended = message.extendedTextMessage as { text?: unknown } | undefined;
  if (typeof extended?.text === 'string' && extended.text.length > 0) return extended.text;
  for (const field of ['imageMessage', 'videoMessage', 'documentMessage', 'audioMessage']) {
    const payload = message[field] as { caption?: unknown } | undefined;
    const caption = payload?.caption;
    if (typeof caption === 'string' && caption.length > 0) return caption;
  }
  const location = message.locationMessage as { name?: unknown; address?: unknown } | undefined;
  if (location) {
    const name = typeof location.name === 'string' ? location.name : '';
    const address = typeof location.address === 'string' ? location.address : '';
    return [name, address].filter(Boolean).join(', ');
  }
  const contact = message.contactMessage as { displayName?: unknown } | undefined;
  if (typeof contact?.displayName === 'string') return contact.displayName;
  return '';
}

/** The media a payload describes, when it describes any. The bytes stay on WhatsApp. */
function mediaIn(
  message: Record<string, unknown>,
): { kind: string; mime: string; name: string | null; caption: string | null } | null {
  const kinds: [string, string][] = [
    ['imageMessage', 'IMAGE'],
    ['videoMessage', 'VIDEO'],
    ['audioMessage', 'AUDIO'],
    ['documentMessage', 'DOCUMENT'],
    ['stickerMessage', 'STICKER'],
  ];
  for (const [field, kind] of kinds) {
    const payload = message[field] as { mimetype?: unknown; fileName?: unknown; caption?: unknown } | undefined;
    if (!payload) continue;
    const mime =
      typeof payload.mimetype === 'string' && payload.mimetype.length > 0 ? payload.mimetype : 'application/octet-stream';
    return {
      kind,
      mime,
      name: typeof payload.fileName === 'string' && payload.fileName.length > 0 ? payload.fileName : null,
      caption: typeof payload.caption === 'string' && payload.caption.length > 0 ? payload.caption : null,
    };
  }
  return null;
}

/** Whether this payload is one of the library's own bookkeeping messages. */
function isBookkeeping(message: Record<string, unknown>): boolean {
  if (message.protocolMessage || message.senderKeyDistributionMessage || message.receiptMessage) return true;
  // A payload carrying nothing but context info is an edit or a reaction's envelope, not a new sentence.
  const keys = Object.keys(message).filter((key) => key !== 'messageContextInfo');
  return keys.length === 0;
}

/**
 * The row a payload should become, or null when it is not a message worth storing.
 *
 * Null is a decision, and each reason is deliberate: no id means WhatsApp gave no identity to de-duplicate
 * on, no conversation means there is nobody on the other side, and bookkeeping payloads are not things
 * anybody said. Everything else is stored, including a message typed on the phone itself, because the
 * console has to show both sides of a thread.
 */
export function toMessageRow(lineNumber: string, message: WhatsAppIncomingMessage): WhatsAppMessageRow | null {
  const id = message.key?.id ?? null;
  const conversationJid = message.key?.remoteJid ?? null;
  if (!id || !conversationJid) return null;
  if (NOT_A_CONVERSATION.some((suffix) => conversationJid.endsWith(suffix))) return null;
  const payload = message.message ?? null;
  if (!payload || isBookkeeping(payload)) return null;

  const media = mediaIn(payload);
  const body = wordsIn(payload);
  // A payload with neither words nor a described attachment is not something a person can be shown: the
  // library sometimes emits an empty envelope around a deleted message.
  if (body.length === 0 && !media) return null;

  const fromMe = message.key?.fromMe === true;
  const stamp = message.messageTimestamp;
  const seconds = typeof stamp === 'number' ? stamp : typeof stamp?.toNumber === 'function' ? stamp.toNumber() : null;
  // A message without a timestamp is stamped now: the moment it reached us is a fact, and the alternative
  // is a row that cannot be ordered inside its own conversation.
  const sentAt = seconds !== null && Number.isFinite(seconds) ? new Date(seconds * 1000) : new Date();

  return {
    lineNumber,
    conversationJid,
    providerMessageId: id,
    direction: fromMe ? 'OUTBOUND' : 'INBOUND',
    // Everything the socket sees came off the line: the other side writing to it, and the owner writing from
    // their own phone. The platform's own sends are recorded by the outbox, not here.
    source: 'LINE',
    // A message that reached us has arrived; there is no delivery of it left for the platform to report. An
    // acknowledgement for one of our own sends is applied later, by the update handler.
    deliveryStatus: 'RECEIVED',
    // In a group the sender is the participant; the group is the conversation. In a direct chat the two are
    // the same jid, and storing it keeps a reader from having to know that rule.
    senderJid: message.key?.participant ?? (fromMe ? null : conversationJid),
    senderName: fromMe ? null : (message.pushName ?? null),
    body,
    mediaKind: media?.kind ?? null,
    mediaMime: media?.mime ?? null,
    mediaName: media?.name ?? null,
    mediaCaption: media?.caption ?? null,
    sentAt,
  };
}

/**
 * Writes messages down, and answers whether the row was new.
 *
 * "New" is the useful answer rather than "ok": a redelivery is the normal case after a reconnect, and a
 * caller that could not tell a duplicate from an insert would log a healthy link as if it were storing
 * everything twice.
 */
@Injectable()
export class WhatsAppMessagesService {
  constructor(@Inject(DB) private readonly db: Db) {}

  /** Stores one inbound payload under the line it arrived on. */
  async recordInbound(
    lineNumber: string,
    message: WhatsAppIncomingMessage,
  ): Promise<{ inserted: boolean; row: WhatsAppMessageRow | null }> {
    const row = toMessageRow(lineNumber, message);
    if (!row) return { inserted: false, row: null };
    const inserted = await this.insert(row);
    return { inserted, row };
  }

  /** Stores one message this process sent, so the console shows what went over the wire, not what was typed. */
  async recordOutbound(input: {
    lineNumber: string;
    conversationJid: string;
    providerMessageId: string;
    body: string;
    sentAt?: Date;
  }): Promise<{ inserted: boolean }> {
    return {
      inserted: await this.insert({
        lineNumber: input.lineNumber,
        conversationJid: input.conversationJid,
        providerMessageId: input.providerMessageId,
        direction: 'OUTBOUND',
        // WhatsApp answered the send with an id before this row was written, so it is out of our hands and
        // the provider's acknowledgements move it on from here.
        deliveryStatus: 'SENT',
        // Written by the platform, through the outbox, and only ever called from there. The socket's echo of
        // the same message carries the same provider id, so the unique key keeps it from becoming a second
        // row - and if it did arrive first it would be filed as LINE, which is the one case this cannot tell
        // apart. The outbox path records before the echo is handled, so it does not.
        source: 'PLATFORM',
        senderJid: null,
        senderName: null,
        body: input.body,
        mediaKind: null,
        mediaMime: null,
        mediaName: null,
        mediaCaption: null,
        sentAt: input.sentAt ?? new Date(),
      }),
    };
  }

  /**
   * Applies one acknowledgement from WhatsApp to the row it belongs to.
   *
   * The provider is the only thing that knows whether a message reached the handset, so its word is the
   * record - but its events do not arrive in order, and one that arrived late must not undo what a later one
   * already proved. The row moves forward or not at all; a status that would walk backwards is dropped and
   * the answer says so, which is what makes this safe to call for every event the socket hands over.
   *
   * Answers false when there is nothing to change: an unknown message id (a row written before this existed,
   * or one that was never stored) and an acknowledgement that does not advance the state both look the same
   * to a caller, and neither is a failure worth an error.
   */
  async markDeliveryStatus(
    lineNumber: string,
    providerMessageId: string,
    next: WhatsAppMessageStatus,
  ): Promise<boolean> {
    const where = and(
      eq(schema.whatsappMessages.lineNumber, lineNumber),
      eq(schema.whatsappMessages.providerMessageId, providerMessageId),
    );
    const existing = await this.db
      .select({ status: schema.whatsappMessages.deliveryStatus })
      .from(schema.whatsappMessages)
      .where(where)
      .limit(1);
    const current = existing[0]?.status;
    if (!current) return false;
    if (!statusMovesForward(current, next)) return false;
    await this.db.update(schema.whatsappMessages).set({ deliveryStatus: next }).where(where);
    return true;
  }

  /**
   * Records that a message was edited, and what it said before.
   *
   * One transaction, because the two halves are one fact: the edit row says what was replaced, and the message
   * row moves to the new text. A crash between them would leave a message showing text its own history says it
   * never had, or a history row for a change the message does not reflect.
   *
   * An edit for a message this deployment does not have - the socket was down when the original arrived, or the
   * number was paired after it - is stored as an orphan rather than dropped: `messageId` null, no previous text
   * because there is none here to keep, and the new text recorded. It answers "an edit happened on this message"
   * without pretending to know what it said before, which is the honest half of the record.
   */
  async recordEdit(lineNumber: string, edit: WhatsAppEdit): Promise<'stored' | 'orphan'> {
    return this.db.transaction(async (tx) => {
      const [existing] = await tx
        .select({
          id: schema.whatsappMessages.id,
          body: schema.whatsappMessages.body,
          mediaCaption: schema.whatsappMessages.mediaCaption,
        })
        .from(schema.whatsappMessages)
        .where(
          and(
            eq(schema.whatsappMessages.lineNumber, lineNumber),
            eq(schema.whatsappMessages.providerMessageId, edit.providerMessageId),
          ),
        )
        .limit(1);

      if (!existing) {
        await tx.insert(schema.whatsappMessageEdits).values({
          messageId: null,
          providerMessageId: edit.providerMessageId,
          lineNumber,
          previousBody: null,
          previousCaption: null,
          newBody: edit.body,
          newCaption: edit.caption,
          editedAt: edit.editedAt,
        });
        return 'orphan' as const;
      }

      await tx.insert(schema.whatsappMessageEdits).values({
        messageId: existing.id,
        providerMessageId: edit.providerMessageId,
        lineNumber,
        previousBody: existing.body,
        previousCaption: existing.mediaCaption,
        newBody: edit.body,
        newCaption: edit.caption,
        editedAt: edit.editedAt,
      });
      await tx
        .update(schema.whatsappMessages)
        .set({
          body: edit.body,
          // A caption only moves when the edit carried one: a text edit on a photo does not remove the words
          // under it, and nulling it here would lose what the sender wrote beneath the file.
          ...(edit.caption === null ? {} : { mediaCaption: edit.caption }),
          editedAt: edit.editedAt,
        })
        .where(eq(schema.whatsappMessages.id, existing.id));
      return 'stored' as const;
    });
  }

  /**
   * Records that a message was taken back.
   *
   * The message row is what the console reads, so it is marked in the same transaction as the record row: when
   * it was revoked and who did it. The words are not deleted - the row still says the message was there, and
   * what it said is the record of what the person was shown before it was withdrawn - but the read side stops
   * serving them.
   *
   * A revoke for a message this deployment does not have is kept rather than dropped: the record row lands with
   * no `message_id`, which is the only place the fact can live when there is no row to mark. That is also the
   * case when a revoke and its message cross on the wire, and it is why the record exists at all.
   */
  async recordRevoke(lineNumber: string, revoke: WhatsAppRevoke): Promise<'revoked' | 'unknown'> {
    return this.db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ id: schema.whatsappMessages.id, revokedAt: schema.whatsappMessages.revokedAt })
        .from(schema.whatsappMessages)
        .where(
          and(
            eq(schema.whatsappMessages.lineNumber, lineNumber),
            eq(schema.whatsappMessages.providerMessageId, revoke.providerMessageId),
          ),
        )
        .limit(1);

      await tx.insert(schema.whatsappMessageRevokes).values({
        messageId: existing?.id ?? null,
        providerMessageId: revoke.providerMessageId,
        lineNumber,
        revokedAt: revoke.revokedAt,
        revokedBy: revoke.revokedBy,
      });

      if (!existing) return 'unknown' as const;

      // A second revoke for the same message changes nothing: the first one is when it was taken back, and
      // overwriting it would move a fact that already happened.
      if (existing.revokedAt) return 'revoked' as const;

      await tx
        .update(schema.whatsappMessages)
        .set({ revokedAt: revoke.revokedAt, revokedBy: revoke.revokedBy })
        .where(eq(schema.whatsappMessages.id, existing.id));
      return 'revoked' as const;
    });
  }

  /**
   * Writes one message, honouring a revoke that arrived before it.
   *
   * A revoke can reach us before the message it belongs to: the socket was down when the message came in, or the
   * two crossed on the wire. The record table keeps that revoke, and this is where the record is honoured - the
   * message is stored already marked, so the console never shows words the sender had taken back. Recording a
   * revoke and then serving the message anyway would be worse than not recording it, because the record says we
   * handled it.
   *
   * The record is linked to the row in the same transaction, so a message that arrives after its revoke leaves
   * nothing behind claiming to be an orphan.
   */
  private async insert(row: WhatsAppMessageRow): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [waiting] = await tx
        .select({
          revokedAt: schema.whatsappMessageRevokes.revokedAt,
          revokedBy: schema.whatsappMessageRevokes.revokedBy,
        })
        .from(schema.whatsappMessageRevokes)
        .where(
          and(
            eq(schema.whatsappMessageRevokes.lineNumber, row.lineNumber),
            eq(schema.whatsappMessageRevokes.providerMessageId, row.providerMessageId),
          ),
        )
        // The first revoke is when it was taken back; a later one does not move it.
        .orderBy(schema.whatsappMessageRevokes.revokedAt)
        .limit(1);

      const written = await tx
        .insert(schema.whatsappMessages)
        .values(waiting ? { ...row, revokedAt: waiting.revokedAt, revokedBy: waiting.revokedBy } : row)
        .onConflictDoNothing({ target: [schema.whatsappMessages.lineNumber, schema.whatsappMessages.providerMessageId] })
        .returning({ id: schema.whatsappMessages.id });

      if (written.length > 0 && waiting) {
        await tx
          .update(schema.whatsappMessageRevokes)
          .set({ messageId: written[0]!.id })
          .where(
            and(
              eq(schema.whatsappMessageRevokes.lineNumber, row.lineNumber),
              eq(schema.whatsappMessageRevokes.providerMessageId, row.providerMessageId),
              isNull(schema.whatsappMessageRevokes.messageId),
            ),
          );
      }
      return written.length > 0;
    });
  }
}
