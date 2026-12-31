import { Inject, Injectable } from '@nestjs/common';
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

/** What the store knows how to write. Nothing here decides whether the message is worth keeping. */
export type WhatsAppMessageRow = {
  lineNumber: string;
  conversationJid: string;
  providerMessageId: string;
  direction: 'INBOUND' | 'OUTBOUND';
  /** The console sent it, or it came off the line - which includes the owner typing on their own phone. */
  source: 'PLATFORM' | 'LINE' | 'NOT_RECORDED';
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

  private async insert(row: WhatsAppMessageRow): Promise<boolean> {
    const written = await this.db
      .insert(schema.whatsappMessages)
      .values(row)
      .onConflictDoNothing({ target: [schema.whatsappMessages.lineNumber, schema.whatsappMessages.providerMessageId] })
      .returning({ id: schema.whatsappMessages.id });
    return written.length > 0;
  }
}
