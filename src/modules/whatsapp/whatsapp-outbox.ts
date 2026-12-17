import { and, asc, eq, sql } from 'drizzle-orm';
import { schema, type Db } from '../../db/db.js';
import type { WhatsAppTransport } from '../auth/otp/senders.js';

/**
 * The one place a message crosses from the api process to the process that holds the socket.
 *
 * The api cannot call the socket: the socket lives in the worker, which owns the link under an advisory lock,
 * and a second process dialling WhatsApp with the same credentials is the thing that lock exists to prevent.
 * So the api writes a row and the worker sends it. That is not an indirection for its own sake - it is also
 * what makes the send auditable: the row records who it was for, what was sent, when the library accepted it,
 * and the library's own words when it did not.
 *
 * The transport waits for the terminal state rather than returning as soon as it enqueued, because a login
 * code that was only queued is a code nobody received, and the dispatcher's fallback to email has to be able
 * to fire on that. Waiting is bounded: past the deadline the row stays QUEUED and the caller is told nothing
 * was sent, which is the truth it can act on.
 */
export type OutboxMessage = {
  toPhone: string;
  body: string;
};

/** How long a caller waits for the worker to send before the send is treated as not having happened. */
export const WHATSAPP_OUTBOX_WAIT_MS = 8_000;
/** How often the waiter looks at the row. Short: the worker's own poll is the longer interval. */
const POLL_MS = 250;

/** Digits only, and a JID built from them. A number typed with spaces or a plus is the same number. */
export function whatsappJid(phone: string): string | null {
  const digits = phone.replace(/[^\d]/g, '').replace(/^00/, '');
  if (digits.length < 8) return null;
  return `${digits}@s.whatsapp.net`;
}

export class WhatsAppOutbox {
  constructor(private readonly db: Db) {}

  async enqueue(message: OutboxMessage): Promise<{ id: string }> {
    const [row] = await this.db
      .insert(schema.whatsappOutbox)
      .values({ toPhone: message.toPhone, body: message.body })
      .returning({ id: schema.whatsappOutbox.id });
    return row;
  }

  /**
   * The next message the worker should send, claimed so two workers cannot both send it.
   *
   * `for update skip locked` is the whole mechanism: a row is taken by one process and invisible to the other
   * until its transaction ends, so a redeploy that briefly runs two workers cannot send a code twice.
   */
  async claimNext(): Promise<{ id: string; toPhone: string; body: string } | null> {
    const claimed = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .select({ id: schema.whatsappOutbox.id, toPhone: schema.whatsappOutbox.toPhone, body: schema.whatsappOutbox.body })
        .from(schema.whatsappOutbox)
        .where(eq(schema.whatsappOutbox.status, 'QUEUED'))
        .orderBy(asc(schema.whatsappOutbox.createdAt))
        .limit(1)
        .for('update', { skipLocked: true });
      if (!row) return null;
      await tx
        .update(schema.whatsappOutbox)
        .set({ status: 'SENDING', attempts: sql`${schema.whatsappOutbox.attempts} + 1` })
        .where(eq(schema.whatsappOutbox.id, row.id));
      return row;
    });
    return claimed;
  }

  async markSent(id: string, at = new Date()): Promise<void> {
    await this.db
      .update(schema.whatsappOutbox)
      .set({ status: 'SENT', sentAt: at, failureCode: null, failureDetail: null })
      .where(eq(schema.whatsappOutbox.id, id));
  }

  async markFailed(id: string, code: string, detail: string): Promise<void> {
    await this.db.update(schema.whatsappOutbox).set({ status: 'FAILED', failureCode: code, failureDetail: detail }).where(eq(schema.whatsappOutbox.id, id));
  }

  async find(id: string): Promise<{ status: string; sentAt: Date | null; failureCode: string | null; failureDetail: string | null } | null> {
    const [row] = await this.db
      .select({
        status: schema.whatsappOutbox.status,
        sentAt: schema.whatsappOutbox.sentAt,
        failureCode: schema.whatsappOutbox.failureCode,
        failureDetail: schema.whatsappOutbox.failureDetail,
      })
      .from(schema.whatsappOutbox)
      .where(eq(schema.whatsappOutbox.id, id));
    return row ?? null;
  }

  /** How many rows are still waiting. The console shows it so a stuck queue is visible rather than guessed. */
  async queued(): Promise<number> {
    const [row] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.whatsappOutbox)
      .where(and(eq(schema.whatsappOutbox.status, 'QUEUED')));
    return row?.count ?? 0;
  }
}

/**
 * The transport the OTP dispatcher sees.
 *
 * `send` answers only when the row reached a terminal state. A timeout is a throw, because "queued" is not
 * "delivered" and the dispatcher's next channel has to be allowed to run.
 */
export class WhatsAppOutboxTransport implements WhatsAppTransport {
  constructor(
    private readonly outbox: WhatsAppOutbox,
    private readonly waitMs = WHATSAPP_OUTBOX_WAIT_MS,
  ) {}

  async send(to: string, text: string): Promise<void> {
    if (!whatsappJid(to)) throw new Error('this phone number cannot be turned into a WhatsApp address');
    const { id } = await this.outbox.enqueue({ toPhone: to, body: text });
    const deadline = Date.now() + this.waitMs;
    while (Date.now() < deadline) {
      const row = await this.outbox.find(id);
      if (row?.status === 'SENT') return;
      if (row?.status === 'FAILED') throw new Error(row.failureDetail ?? row.failureCode ?? 'the WhatsApp send failed');
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    // Left QUEUED on purpose: a worker that comes up later will still send it, and the row is the record that
    // this call did not wait long enough. The caller is told nothing was delivered, which is what it acts on.
    throw new Error('the WhatsApp session did not confirm the send in time');
  }
}
