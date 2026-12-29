import { Injectable, Logger } from '@nestjs/common';
import { Queue, QueueEvents } from 'bullmq';
import { Redis } from 'ioredis';
import { loadConfig } from '../../config.js';

/**
 * The login code's way from the api process to the socket, which lives in the worker.
 *
 * A code is a live secret and a table keeps what is written to it, so the code does not go through one: the
 * outbox carried it as a row body and that row is readable for as long as the row lives. Here the code travels
 * on the queue the deployment already runs, the worker sends it, and both sides drop it: the job is removed
 * when it finishes, and nothing anywhere stores the digits.
 *
 * The wait is the card's rule, kept from the outbox transport it replaces: "queued" is not "delivered", and a
 * person is waiting for the code. So this resolves only once the worker has confirmed the send, and throws
 * with a reason when the worker refused or said nothing at all - which is what makes the login flow fall
 * through to email instead of telling somebody a code is on its way.
 */
export const WHATSAPP_OTP_QUEUE = 'whatsapp-otp';

export type WhatsAppOtpJob = { to: string; text: string };

/** What a transport needs from the api-to-worker hop. Narrow on purpose: one method, and no database. */
export interface WhatsAppOtpDispatch {
  send(job: WhatsAppOtpJob): Promise<void>;
}

/** The number as the socket addresses it. Not a conversation: the socket resolves the rest. */
export function whatsappJid(phone: string): string {
  return `${phone.replace(/[^0-9]/g, '')}@s.whatsapp.net`;
}

const DEFAULT_WAIT_MS = 8_000;

@Injectable()
export class WhatsAppOtpDispatchService implements WhatsAppOtpDispatch {
  private readonly logger = new Logger('whatsapp-otp');
  /** A worker's side handed in by a test, so the flow can be exercised without Redis. */
  private override: WhatsAppOtpDispatch | null = null;
  private connection: Redis | null = null;
  private queue: Queue<WhatsAppOtpJob> | null = null;
  private events: QueueEvents | null = null;

  /**
   * Stand in for the worker. Tests only: the seam is the same one the queue implements, so what they prove
   * about the transport holds for the real hop as well.
   */
  use(dispatch: WhatsAppOtpDispatch | null): void {
    this.override = dispatch;
  }

  async send(job: WhatsAppOtpJob): Promise<void> {
    if (this.override) return this.override.send(job);
    const { queue, events } = this.ensure();
    const added = await queue.add(WHATSAPP_OTP_QUEUE, job, {
      // One attempt and no copies: a retry is a second code arriving, and a finished job left in Redis is the
      // thing this whole change exists to avoid - the digits have to be gone the moment the send is done.
      attempts: 1,
      removeOnComplete: true,
      removeOnFail: true,
    });
    try {
      await added.waitUntilFinished(events, DEFAULT_WAIT_MS);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (/timed out|timeout/i.test(reason)) {
        // The cause is kept: the caller's sentence is the human half, and the queue's own error is what the next
        // person needs when a timeout is not a timeout - a closed connection and a slow worker read the same
        // from the sentence alone.
        throw new Error('the WhatsApp worker did not confirm the send in time, so the code was not delivered', {
          cause: error,
        });
      }
      throw new Error(`the WhatsApp worker could not send the code: ${reason}`, { cause: error });
    }
  }

  private ensure(): { queue: Queue<WhatsAppOtpJob>; events: QueueEvents } {
    if (this.queue && this.events) return { queue: this.queue, events: this.events };
    const url = loadConfig().REDIS_URL;
    // maxRetriesPerRequest null is BullMQ's requirement for a blocking connection, the same setting the
    // worker's own connection uses.
    this.connection = new Redis(url, { maxRetriesPerRequest: null });
    this.queue = new Queue<WhatsAppOtpJob>(WHATSAPP_OTP_QUEUE, { connection: this.connection });
    this.events = new QueueEvents(WHATSAPP_OTP_QUEUE, { connection: this.connection.duplicate() });
    this.logger.log(`login codes go to the worker on the ${WHATSAPP_OTP_QUEUE} queue`);
    return { queue: this.queue, events: this.events };
  }

  async onModuleDestroy(): Promise<void> {
    await this.events?.close().catch(() => undefined);
    await this.queue?.close().catch(() => undefined);
    this.connection?.disconnect();
  }
}

/**
 * The worker's side: take the code off the queue and put it on the line.
 *
 * `null` in place of a stored body is what keeps the code out of the database on this side too - the socket
 * writes a row for every message it sends so the console can show the conversation, and a code is not part of
 * a conversation. A socket that answers null did not send, and throwing is what tells the api waiting on the
 * other end of the queue that no code arrived.
 */
export async function handleWhatsAppOtpJob(
  socket: { send(jid: string, text: string, stored?: { body: string } | null): Promise<unknown> },
  job: WhatsAppOtpJob,
): Promise<void> {
  const sent = await socket.send(job.to, job.text, null);
  if (!sent) throw new Error('the WhatsApp line did not accept the code');
}
