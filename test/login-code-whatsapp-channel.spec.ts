import request from 'supertest';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { WhatsAppSessionService } from '../src/modules/whatsapp/whatsapp-session.service.js';
import { WhatsAppOutboxService } from '../src/modules/whatsapp/whatsapp-outbox.service.js';
import { WhatsAppOtpDispatchService, type WhatsAppOtpJob } from '../src/modules/whatsapp/whatsapp-otp-dispatch.service.js';
import { SettingsService } from '../src/modules/platform/settings.service.js';

/**
 * The login code's first channel: the platform's own WhatsApp line (#325), carried to the worker on the queue
 * (#393).
 *
 * The card's rules are the tests: WhatsApp first, then email; a channel that cannot send is not reported as
 * having sent; when the line is down the refusal says so instead of accepting a code nobody will receive; and -
 * the rule that shaped this transport - a code that has been sent must not be readable in any table afterwards.
 * The transport's own failure modes are pinned in `whatsapp-otp-transport.spec.ts`.
 */
let ctx: TestCtx;

beforeAll(async () => {
  ctx = await createTestApp();
  await seededContext(ctx, 2);
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

/** A test number, and the one number this file allows. Nothing here dials a real person. */
const MOBILE = '+201000000001';
process.env.WHATSAPP_ALLOWLIST = '201000000001';

/** What the worker's side received, in place of the queue: the same seam, with no Redis in the test. */
const handed: WhatsAppOtpJob[] = [];

/** The card's order, switched on: WhatsApp first, then email. */
async function enableChannels() {
  await ctx.app.get(SettingsService).set('otp', {
    codeLength: 6,
    lifetimeMinutes: 10,
    maxAttempts: 5,
    resendWaitSeconds: 0,
    channels: { whatsapp: { enabled: true }, email: { enabled: true }, sms: { enabled: false } },
  });
}

/** A person with a mobile, so the WhatsApp channel has an address to send to. */
async function personWithMobile(email: string) {
  const [row] = await ctx.db
    .update(schema.users)
    .set({ mobile: MOBILE })
    .where(sql`lower(${schema.users.email}) = lower(${email})`)
    .returning({ id: schema.users.id });
  return row!.id;
}

/** The code the worker was handed, from the message the person would read. */
function codeHanded(): string {
  const text = handed.at(-1)?.text ?? '';
  const match = text.match(/\d{6}/);
  expect(match, `no code in the message the worker was handed: ${text}`).not.toBeNull();
  return match![0];
}

/**
 * Every text-bearing column of every table, searched for the code.
 *
 * This is the rule the card asks for, written as a check rather than as a promise: after a code has been sent,
 * reading the database must not give you a usable one. A stored hash is fine - it is not the code - so the
 * search looks for the digits standing on their own rather than inside a hex digest, which is what a hash and a
 * signature look like. A code in a message body, a log line or a settings value is surrounded by spaces, quotes
 * or Arabic text, and that is what this catches.
 */
async function tablesContaining(code: string): Promise<string[]> {
  const columns = (await ctx.db.execute(sql`
    SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND data_type IN ('text', 'character varying', 'character', 'json', 'jsonb')
    ORDER BY table_name, column_name
  `)) as unknown as { rows: { table_name: string; column_name: string }[] };
  const hits: string[] = [];
  for (const { table_name: table, column_name: column } of columns.rows) {
    const found = (await ctx.db.execute(
      sql.raw(`SELECT "${column}"::text AS value FROM "${table}" WHERE "${column}"::text LIKE '%${code}%' LIMIT 5`),
    )) as unknown as { rows: { value: string }[] };
    for (const row of found.rows) {
      // Digits inside a hex digest are surrounded by hex characters, so they are not the code anybody can read
      // and type. Everywhere a code would really sit - a message body, a log line, a JSON value - it is bounded
      // by a space, a quote or Arabic text, and that is what this matches.
      const standalone = new RegExp(`(^|[^0-9a-f])${code}([^0-9a-f]|$)`, 'i').test(row.value ?? '');
      if (standalone) hits.push(`${table}.${column}`);
    }
  }
  return hits;
}

describe('a login code when the WhatsApp line is not connected', () => {
  it('goes by email and says email, without handing the worker anything', async () => {
    await enableChannels();
    await personWithMobile('owner1@zmarketeer.com');
    ctx.app.get(WhatsAppOtpDispatchService).use({ send: async (job) => void handed.push(job) });

    const res = await request(ctx.http()).post('/v1/auth/login-code').send({ email: 'owner1@zmarketeer.com' });
    expect(res.status, String(res.text).slice(0, 300)).toBe(202);
    // The answer names the channel that actually carried it.
    expect(res.body.channel).toBe('email');
    // And nothing was queued for a line that would not have answered.
    expect(handed).toEqual([]);
  });
});

describe('a login code when the WhatsApp line is linked', () => {
  it('goes by WhatsApp, addressed to the person\'s own number, and leaves no usable code in any table', async () => {
    await enableChannels();
    const sessions = ctx.app.get(WhatsAppSessionService);
    await sessions.markLinked({ me: { id: '201000000000:12@s.whatsapp.net' } }, '201000000000');
    await personWithMobile('owner3@zmarketeer.com');
    ctx.app.get(WhatsAppOtpDispatchService).use({ send: async (job) => void handed.push(job) });

    const res = await request(ctx.http()).post('/v1/auth/login-code').send({ email: 'owner3@zmarketeer.com' });
    expect(res.status, String(res.text).slice(0, 300)).toBe(202);
    expect(res.body.channel).toBe('whatsapp');

    // The worker was handed the message and the address, and the address is the person's own number.
    expect(handed.length).toBeGreaterThan(0);
    expect(handed.at(-1)!.to).toBe('201000000001@s.whatsapp.net');
    expect(handed.at(-1)!.text).toMatch(/كود الدخول/);

    const code = codeHanded();
    // The rule, checked rather than promised: nothing in the database carries the code.
    expect(await tablesContaining(code)).toEqual([]);

    // The code that was handed over is not a code that can be read back from the login-code row either: that row
    // keeps a hash, and the hash does not contain the digits.
    const [row] = await ctx.db.select().from(schema.loginCodes).orderBy(sql`${schema.loginCodes.createdAt} desc`).limit(1);
    expect(row!.codeHash).not.toContain(code);
  });

  /**
   * The check above is only worth its green if it can fail, so here it is against the shape this change removed:
   * a code written into an outbox row. If the scanner ever stops reaching the tables, this test goes red before
   * the one above can pass for the wrong reason.
   */
  it('the check itself finds a code when one is stored', async () => {
    const code = '271828';
    const outbox = ctx.app.get(WhatsAppOutboxService);
    await outbox.enqueue({
      lineNumber: '201000000000',
      conversationJid: '201000000001@s.whatsapp.net',
      body: `كود الدخول الخاص بك هو ${code}.`,
      idempotencyKey: `leak-check:${code}`,
    });
    expect(await tablesContaining(code)).toContain('whatsapp_outbox.body');
  });
});
