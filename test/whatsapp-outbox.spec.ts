import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestApp, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { WhatsAppOutbox, WhatsAppOutboxTransport, whatsappJid } from '../src/modules/whatsapp/whatsapp-outbox.js';
import { EmailOtpSender, WhatsAppOtpSender, type OtpSender, type WhatsAppTransport } from '../src/modules/auth/otp/senders.js';
import { deliverOtp } from '../src/modules/auth/otp/channels.js';

/**
 * The queue between the api and the socket (board card #393).
 *
 * The api cannot call the process that holds the link, so a message is a row. These cases pin the two things
 * that matter about it: a caller is told "sent" only after the worker recorded that the library accepted the
 * message, and anything short of that falls through to the next channel instead of being counted as delivered.
 */
let ctx: TestCtx;
let outbox: WhatsAppOutbox;

beforeAll(async () => {
  ctx = await createTestApp();
  outbox = new WhatsAppOutbox(ctx.db as never);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

/** Stands in for the worker: claims a row, then records the outcome the library gave. */
async function workerOnce(outcome: 'sent' | 'failed') {
  const row = await outbox.claimNext();
  if (!row) return null;
  if (outcome === 'sent') await outbox.markSent(row.id);
  else await outbox.markFailed(row.id, 'SEND_FAILED', 'not-authorized');
  return row;
}

describe('the address', () => {
  it('is built from the digits, so a number typed with a plus or spaces is the same number', () => {
    expect(whatsappJid('+20 109 285 8785')).toBe('201092858785@s.whatsapp.net');
    expect(whatsappJid('00201092858785')).toBe('201092858785@s.whatsapp.net');
    expect(whatsappJid('123')).toBeNull();
  });
});

describe('the queue', () => {
  it('is claimed once, marked sent, and then carries the time the library accepted it', async () => {
    const { id } = await outbox.enqueue({ toPhone: '201000000001', body: 'code 1234' });
    const claimed = await outbox.claimNext();
    expect(claimed?.id).toBe(id);
    // A second claim finds nothing: the first took it, which is what stops two workers sending one code.
    expect(await outbox.claimNext()).toBeNull();
    await outbox.markSent(id);
    const row = await outbox.find(id);
    expect(row?.status).toBe('SENT');
    expect(row?.sentAt).toBeInstanceOf(Date);
  });

  it('keeps the library\u2019s own words when a send fails', async () => {
    const { id } = await outbox.enqueue({ toPhone: '201000000002', body: 'code 9999' });
    await workerOnce('failed');
    const row = await outbox.find(id);
    expect(row).toMatchObject({ status: 'FAILED', failureCode: 'SEND_FAILED', failureDetail: 'not-authorized' });
  });
});

describe('the transport', () => {
  it('answers only once the worker recorded the send, and not before', async () => {
    const transport = new WhatsAppOutboxTransport(outbox, 5_000);
    let resolved = false;
    const sending = transport.send('201000000003', 'code 4321').then(() => {
      resolved = true;
    });
    // Nothing has claimed it yet, so the caller is still waiting: "queued" is not "delivered".
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(resolved).toBe(false);
    await workerOnce('sent');
    await sending;
    expect(resolved).toBe(true);
  });

  it('refuses rather than reporting success when the send failed', async () => {
    const transport = new WhatsAppOutboxTransport(outbox, 5_000);
    const sending = transport.send('201000000004', 'code 1111');
    await new Promise((resolve) => setTimeout(resolve, 300));
    await workerOnce('failed');
    await expect(sending).rejects.toThrow(/not-authorized/);
  });

  it('gives up at the deadline and leaves the row queued rather than pretending it left', async () => {
    const transport = new WhatsAppOutboxTransport(outbox, 400);
    await expect(transport.send('201000000005', 'code 2222')).rejects.toThrow(/did not confirm/);
    const [row] = await ctx.db.select().from(schema.whatsappOutbox).where(eq(schema.whatsappOutbox.toPhone, '201000000005'));
    expect(row.status).toBe('QUEUED');
  });
});

describe('the dispatcher', () => {
  const settings = { whatsapp: { enabled: true }, email: { enabled: true }, sms: { enabled: true } };
  const email = { channel: 'email' as const, configured: () => true, send: async () => undefined } as OtpSender;

  it('sends over WhatsApp first when the session accepted it', async () => {
    const accepted: string[] = [];
    const transport: WhatsAppTransport = { send: async (to) => void accepted.push(to) };
    const delivered = await deliverOtp(
      [new WhatsAppOtpSender(transport), new EmailOtpSender(null as never)],
      settings,
      { email: 'a@b.c', phone: '201000000006' },
      '123456',
      10,
    );
    expect(delivered.channel).toBe('whatsapp');
    expect(accepted).toEqual(['201000000006']);
  });

  it('falls to email when the session refused, and says WhatsApp did not send', async () => {
    const transport: WhatsAppTransport = {
      send: async () => {
        throw new Error('the WhatsApp session did not confirm the send in time');
      },
    };
    const delivered = await deliverOtp(
      [new WhatsAppOtpSender(transport), email],
      settings,
      { email: 'a@b.c', phone: '201000000007' },
      '123456',
      10,
    );
    expect(delivered.channel).toBe('email');
    expect(delivered.attempts[0]).toMatchObject({ channel: 'whatsapp', outcome: 'send-failed' });
  });

  it('records no-address when the account has no mobile, rather than failing the login', async () => {
    const transport: WhatsAppTransport = { send: async () => undefined };
    const delivered = await deliverOtp([new WhatsAppOtpSender(transport), email], settings, { email: 'a@b.c', phone: null }, '123456', 10);
    expect(delivered.channel).toBe('email');
    expect(delivered.attempts[0]).toMatchObject({ channel: 'whatsapp', outcome: 'no-address' });
  });
});
