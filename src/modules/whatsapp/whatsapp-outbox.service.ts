import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';
import { WhatsAppAllowlist, digitsOnly } from './whatsapp-allowlist.js';
import { REDACTED_OTP_BODY } from './whatsapp-redaction.js';

/**
 * The console's send, written down before it is attempted.
 *
 * A route cannot send: the socket lives in the worker, one per deployment, and the api process has no way to
 * call it. So the console leaves a row and the worker answers it, which is the same seam `pair` and `unlink`
 * use. The difference is that a send has a result a person is waiting for, so the row carries a status and
 * the reason it failed.
 *
 * The one rule this file exists to enforce: a request is a message to a person, and a request that arrives
 * twice must not become two messages. That is the idempotency key, not a comment.
 */

export type WhatsAppOutboxRow = typeof schema.whatsappOutbox.$inferSelect;

/** How long a claimed row may sit in SENDING before the poll reads it as a send that died with its worker. */
export const WHATSAPP_OUTBOX_STALE_MS = 120_000;

/** How long a sent row is kept. Long enough to answer "did we send that?" about a conversation still open. */
export const WHATSAPP_OUTBOX_RETENTION_DAYS = 30;

/** Why a row that was claimed and never answered is marked failed rather than retried. */
export const WHATSAPP_OUTBOX_UNCONFIRMED = 'SEND_UNCONFIRMED';

@Injectable()
export class WhatsAppOutboxService {
  private readonly allowlist: WhatsAppAllowlist;

  constructor(
    @Inject(DB) private readonly db: Db,
    // Optional so a test can hand in its own list; in the app it comes from configuration at construction.
    @Optional() allowlist?: WhatsAppAllowlist,
  ) {
    // Read once, at construction: a number that was allowed when the process started stays allowed until it
    // restarts, so a gate cannot change under a request that is already deciding whether to send.
    this.allowlist = allowlist ?? WhatsAppAllowlist.fromEnv();
  }

  /** Whether this number may be reached at all. Everything that ends on a phone passes this first. */
  allows(number: string | null | undefined): boolean {
    return this.allowlist.allows(number);
  }

  /** Why a number is refused, in words a person reading a log can act on. */
  refusalReason(number: string | null | undefined): string {
    const digits = digitsOnly(number ?? '');
    if (this.allowlist.empty) {
      return 'WHATSAPP_ALLOWLIST is empty, so nothing is sent over WhatsApp; add the number to send to it';
    }
    return `+${digits || '(no number)'} is not on WHATSAPP_ALLOWLIST, so nothing was sent to it`;
  }

  /**
   * The row for this request, whether it was just written or was already there.
   *
   * `inserted` false means the key was used before: the console sent the same sentence twice, or a client
   * retried a request whose answer it never saw. Either way the answer is the row that already exists, because
   * sending it again would be a second message to a person.
   */
  async enqueue(input: {
    lineNumber: string;
    conversationJid: string;
    body: string;
    idempotencyKey: string;
  }): Promise<{ row: WhatsAppOutboxRow; inserted: boolean }> {
    // The gate is here, not in the callers, because this is the only road from the api process to a phone:
    // a console send, a notification and a login code all leave as a row, and a row is what the worker dials.
    if (!this.allows(input.conversationJid)) {
      throw new Error(this.refusalReason(input.conversationJid));
    }
    const written = await this.db
      .insert(schema.whatsappOutbox)
      .values(input)
      .onConflictDoNothing({
        target: [schema.whatsappOutbox.lineNumber, schema.whatsappOutbox.idempotencyKey],
      })
      .returning();
    if (written.length > 0) return { row: written[0]!, inserted: true };
    const existing = await this.db
      .select()
      .from(schema.whatsappOutbox)
      .where(
        and(
          eq(schema.whatsappOutbox.lineNumber, input.lineNumber),
          eq(schema.whatsappOutbox.idempotencyKey, input.idempotencyKey),
        ),
      )
      .limit(1);
    return { row: existing[0]!, inserted: false };
  }

  /**
   * Up to `limit` pending rows on this line, claimed for this poller.
   *
   * Claimed, not read: the update and the read are one statement, so two pollers - a worker that restarted
   * before the old one finished dying, say - cannot both take the same row. `skip locked` keeps them from
   * queueing behind each other either.
   */
  async claim(lineNumber: string, limit = 5): Promise<WhatsAppOutboxRow[]> {
    // The claim is the update: two pollers cannot both take a row, and `skip locked` keeps them from queueing
    // behind each other either. The rows are then read back through the schema so the caller gets the same
    // shape as every other read, rather than the driver's snake_case columns.
    const claimed = (await this.db.execute(sql`
      update ${schema.whatsappOutbox}
         set status = 'SENDING', attempts = attempts + 1
       where id in (
         select id from ${schema.whatsappOutbox}
          where line_number = ${lineNumber} and status = 'PENDING'
          order by requested_at
          limit ${limit}
          for update skip locked
       )
      returning id
    `)) as unknown as { rows: { id: string }[] };
    const ids = (claimed.rows ?? []).map((row) => row.id);
    if (ids.length === 0) return [];
    return this.db
      .select()
      .from(schema.whatsappOutbox)
      .where(inArray(schema.whatsappOutbox.id, ids))
      .orderBy(schema.whatsappOutbox.requestedAt);
  }

  /**
   * The message went out: WhatsApp gave it an id, and the id is written with the status in one statement.
   *
   * A login code's words are cleared in the same statement, because the code has done its job the moment it is
   * delivered: the queue keeps the fact - which line, which number, when, and WhatsApp's id - and stops holding
   * a credential that was valid for ten minutes and would otherwise sit here for thirty days.
   */
  async markSent(id: string, providerMessageId: string): Promise<void> {
    await this.db.execute(sql`
      update ${schema.whatsappOutbox}
         set status = 'SENT', provider_message_id = ${providerMessageId}, sent_at = now(), error = null,
             body = case when idempotency_key like ${'otp:%'} then ${REDACTED_OTP_BODY} else body end
       where id = ${id}::uuid
    `);
  }

  /** It did not go out, and the reason is kept for whoever decides whether to try again. */
  async markFailed(id: string, error: string): Promise<void> {
    await this.db
      .update(schema.whatsappOutbox)
      .set({ status: 'FAILED', error })
      .where(eq(schema.whatsappOutbox.id, id));
  }

  /**
   * Rows claimed by a worker that is gone.
   *
   * A send that was claimed and never answered may or may not have reached WhatsApp, and there is no way to
   * ask. Marking it failed with that word is the honest answer: retrying could double-send, and leaving it
   * SENDING would show a person a message the platform cannot vouch for.
   */
  async sweepStaleSending(olderThanMs = WHATSAPP_OUTBOX_STALE_MS): Promise<number> {
    const cutoff = new Date(Date.now() - olderThanMs);
    const swept = (await this.db.execute(sql`
      update ${schema.whatsappOutbox}
         set status = 'FAILED', error = ${WHATSAPP_OUTBOX_UNCONFIRMED}
       where status = 'SENDING' and requested_at < ${cutoff.toISOString()}
      returning id
    `)) as unknown as { rows: { id: string }[] };
    return swept.rows?.length ?? 0;
  }

  /**
   * Sent rows older than the window, deleted.
   *
   * The outbox is a queue, not a history: what a person said is in `whatsapp_messages`, and the audit row
   * records that it was sent. Keeping the queue itself forever would leave a second copy of every request in
   * a table nobody reads, which is the kind of copy that ends up in a backup years later.
   *
   * Only SENT rows are removed. A FAILED row is somebody's unfinished business and stays until they see it;
   * a PENDING or SENDING row is not old news, it is a message that has not happened yet.
   */
  async purgeSent(olderThanDays = WHATSAPP_OUTBOX_RETENTION_DAYS): Promise<number> {
    const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000);
    const purged = (await this.db.execute(sql`
      delete from ${schema.whatsappOutbox}
       where status = 'SENT' and sent_at is not null and sent_at < ${cutoff.toISOString()}
      returning id
    `)) as unknown as { rows: { id: string }[] };
    return purged.rows?.length ?? 0;
  }

  /** The row as the console reads it back, by id. */
  async byId(id: string): Promise<WhatsAppOutboxRow | undefined> {
    const rows = await this.db
      .select()
      .from(schema.whatsappOutbox)
      .where(eq(schema.whatsappOutbox.id, id))
      .limit(1);
    return rows[0];
  }
}
