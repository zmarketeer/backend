import { sql } from 'drizzle-orm';
import { check, index, integer, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { brands, influencers, users } from './core.js';
import { conversationKind, conversationSide, messageRefKind, messageVisibility } from './enums.js';

const id = () => uuid('id').primaryKey().default(sql`gen_random_uuid()`);
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();

/**
 * A thread is a relationship, not a ticket: one conversation per pair of sides, which is why the kind
 * names the pair and the subjects below fill it in. There is no subject line and no room per coverage,
 * because a thread that opens and closes with each coverage is a thread nobody keeps, and the
 * disagreement about one edit is the same conversation as the next one.
 *
 * The audience is a rule, not a list. Who may read a conversation is derived from its kind and the two
 * subjects it names, so a person joining the platform or the brand sees the threads they are owed
 * without a backfill, and nobody is left out by a membership row that was never written. The
 * alternative, a participants table, stores the same fact twice and lets the two copies disagree
 * about who can read a sentence.
 */
export const conversations = pgTable('conversations', {
  id: id(),
  kind: conversationKind('kind').notNull(),
  // ADMIN_INFLUENCER names the influencer and no brand; ADMIN_BRAND the reverse; BRAND_INFLUENCER both.
  // The check below keeps those three shapes the only ones that can exist.
  influencerId: uuid('influencer_id').references(() => influencers.id, { onDelete: 'cascade' }),
  brandId: uuid('brand_id').references(() => brands.id, { onDelete: 'cascade' }),
  // Who opened it. Nullable: a thread outlives the account that started it, and the messages still say
  // who said what.
  createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  // The list is ordered by the last thing said, so the sort key is stored instead of being derived with
  // a max() over messages on every page load. Null means nobody has said anything yet, which is not
  // the same as an old conversation and sorts accordingly.
  lastMessageAt: timestamp('last_message_at', { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  check(
    'conversations_subjects_ck',
    sql`(${t.kind} = 'ADMIN_INFLUENCER' AND ${t.influencerId} IS NOT NULL AND ${t.brandId} IS NULL)
     OR (${t.kind} = 'ADMIN_BRAND' AND ${t.brandId} IS NOT NULL AND ${t.influencerId} IS NULL)
     OR (${t.kind} = 'BRAND_INFLUENCER' AND ${t.brandId} IS NOT NULL AND ${t.influencerId} IS NOT NULL)`,
  ),
  // One thread per pair. The database holds that rule rather than the service, so two requests that
  // open the same thread at the same moment cannot both succeed and leave a person with two inboxes.
  uniqueIndex('conversations_admin_influencer_uq').on(t.influencerId).where(sql`${t.kind} = 'ADMIN_INFLUENCER'`),
  uniqueIndex('conversations_admin_brand_uq').on(t.brandId).where(sql`${t.kind} = 'ADMIN_BRAND'`),
  uniqueIndex('conversations_brand_influencer_uq').on(t.brandId, t.influencerId).where(sql`${t.kind} = 'BRAND_INFLUENCER'`),
  index('conversations_last_message_idx').on(t.lastMessageAt),
]);

/**
 * A message says who wrote it, on which side, and what they said. The side and the name are stored as
 * they read when it was sent: a person who moves from a brand to the platform must not rewrite who
 * said what last month, and a deleted account must not turn an old sentence into nobody's.
 */
export const messages = pgTable('messages', {
  id: id(),
  conversationId: uuid('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  senderUserId: uuid('sender_user_id').references(() => users.id, { onDelete: 'set null' }),
  senderSide: conversationSide('sender_side').notNull(),
  senderName: text('sender_name').notNull(),
  // Absent means PUBLIC, which is every message the two sides of a thread can read. INTERNAL is the
  // platform's note about a thread: the dispute surface needs it, and a note is not a message either
  // party receives, so the read paths, the preview, the unread count and the notifications all have
  // to agree to leave it out.
  visibility: messageVisibility('visibility').notNull().default('PUBLIC'),
  body: text('body').notNull(),
  // The app retries a send it is not sure landed. The nonce makes the second attempt the same message
  // instead of a second one, which is the difference between a dropped reply and a duplicated sentence.
  clientNonce: text('client_nonce'),
  // What the message is about, when it is about something: a coverage under dispute, a campaign, an
  // invitation. Optional on every message, because the thread is the relationship and a reference is
  // one thing said inside it.
  refKind: messageRefKind('ref_kind'),
  refId: uuid('ref_id'),
  // One attachment per message, because the surfaces draw one card at a time and a model with room
  // for four would be a promise nothing keeps. The size and the type stored here are the ones the
  // object has, read from the store when the message was sent, never the ones the client claimed.
  attachmentKey: text('attachment_key'),
  attachmentMime: text('attachment_mime'),
  attachmentName: text('attachment_name'),
  attachmentBytes: integer('attachment_bytes'),
  // Null even when there is an attachment: a PDF has no duration, and a zero would read as one.
  attachmentDurationSeconds: integer('attachment_duration_seconds'),
  createdAt: createdAt(),
}, (t) => [
  // Reading a thread is always "the last page of this conversation", so the index is that shape.
  index('messages_conversation_created_idx').on(t.conversationId, t.createdAt),
  uniqueIndex('messages_client_nonce_uq')
    .on(t.conversationId, t.senderUserId, t.clientNonce)
    .where(sql`${t.clientNonce} IS NOT NULL`),
  // A thread's campaign is derived from its newest message's reference, and both sides read that. An
  // internal note that carried a ref would silently change what campaign a brand and an influencer see
  // their own thread is about, so the database refuses the combination rather than trusting callers.
  check(
    'messages_internal_no_ref_ck',
    sql`${t.visibility} = 'PUBLIC' OR (${t.refKind} IS NULL AND ${t.refId} IS NULL)`,
  ),
  check(
    'messages_ref_ck',
    sql`(${t.refKind} IS NULL AND ${t.refId} IS NULL) OR (${t.refKind} IS NOT NULL AND ${t.refId} IS NOT NULL)`,
  ),
  // An attachment is a set of facts about one object, so half of it cannot exist: a key with no size
  // is an object nobody can render, and a size with no key is a number about nothing.
  check(
    'messages_attachment_ck',
    sql`(${t.attachmentKey} IS NULL AND ${t.attachmentMime} IS NULL AND ${t.attachmentName} IS NULL AND ${t.attachmentBytes} IS NULL)
     OR (${t.attachmentKey} IS NOT NULL AND ${t.attachmentMime} IS NOT NULL AND ${t.attachmentName} IS NOT NULL AND ${t.attachmentBytes} IS NOT NULL)`,
  ),
  check(
    'messages_attachment_duration_ck',
    sql`${t.attachmentDurationSeconds} IS NULL OR ${t.attachmentKey} IS NOT NULL`,
  ),
]);

/**
 * How far one person has read. No row means nothing has been read, which is the truth for a new thread
 * and needs no row to say it. A row is per user, not per side: two admins reading the same
 * conversation are two readers, so the team's inbox is shared and the read mark is not.
 */
export const conversationReads = pgTable('conversation_reads', {
  conversationId: uuid('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  lastReadAt: timestamp('last_read_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.conversationId, t.userId] }),
  // The inbox asks "what is unread for me" across every conversation, which starts from the user.
  index('conversation_reads_user_idx').on(t.userId),
]);
