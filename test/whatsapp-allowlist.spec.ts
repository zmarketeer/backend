import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { WhatsAppAllowlist } from '../src/modules/whatsapp/whatsapp-allowlist.js';
import { WhatsAppOutboxService } from '../src/modules/whatsapp/whatsapp-outbox.service.js';
import { WhatsAppSessionService } from '../src/modules/whatsapp/whatsapp-session.service.js';
import { SettingsService } from '../src/modules/platform/settings.service.js';

/**
 * The gate between this platform and a phone.
 *
 * A message over WhatsApp ends on somebody's phone, so the rule is not "the channel works" but "this number
 * is on the list". The list starts empty, which reaches nobody, and every other number falls back to email
 * exactly as the platform behaved before the channel existed.
 *
 * The number in this file is a test number. Nothing here dials a person.
 */
const TEST_NUMBER = '201000000001';

describe('the allowlist itself', () => {
  it('reaches nobody when the list is empty, which is how a fresh deployment starts', () => {
    const empty = WhatsAppAllowlist.fromConfig('');
    expect(empty.empty).toBe(true);
    expect(empty.allows(TEST_NUMBER)).toBe(false);
    expect(empty.allows('+201000000001')).toBe(false);
    expect(empty.allows(null)).toBe(false);
  });

  it('matches a number however it is written, because the same number is written three ways', () => {
    const list = WhatsAppAllowlist.fromConfig('+20 100 000 0001');
    expect(list.allows('201000000001')).toBe(true);
    expect(list.allows('+201000000001')).toBe(true);
    expect(list.allows('00201000000001')).toBe(true);
    expect(list.allows('201000000001@s.whatsapp.net')).toBe(true);
  });

  it('does not let a listed number vouch for a longer one', () => {
    const list = WhatsAppAllowlist.fromConfig(TEST_NUMBER);
    expect(list.allows('2010000000012')).toBe(false);
    expect(list.allows('20100000000')).toBe(false);
  });

  it('reads empty entries as nothing rather than as everybody', () => {
    const list = WhatsAppAllowlist.fromConfig(' , ,');
    expect(list.empty).toBe(true);
    expect(list.allows(TEST_NUMBER)).toBe(false);
  });
});

describe('the gate on the outbox, which is the only road to a phone', () => {
  it('refuses a number that is not listed, and writes no row for the worker to dial', async () => {
    let written = 0;
    const db = {
      insert: () => {
        written += 1;
        return { values: () => ({ onConflictDoNothing: () => ({ returning: async () => [] }) }) };
      },
    };
    const outbox = new WhatsAppOutboxService(db as never, WhatsAppAllowlist.fromConfig(''));

    await expect(
      outbox.enqueue({
        lineNumber: '201000000000',
        conversationJid: `${TEST_NUMBER}@s.whatsapp.net`,
        body: 'كود الدخول الخاص بك هو 1234',
        idempotencyKey: 'key-not-allowed',
      }),
    ).rejects.toThrow(/WHATSAPP_ALLOWLIST is empty/);
    expect(written).toBe(0);
  });

  it('says which number was refused when the list has entries but not this one', () => {
    const outbox = new WhatsAppOutboxService({} as never, WhatsAppAllowlist.fromConfig('201000000009'));
    expect(outbox.allows(TEST_NUMBER)).toBe(false);
    expect(outbox.refusalReason(TEST_NUMBER)).toBe(`+${TEST_NUMBER} is not on WHATSAPP_ALLOWLIST, so nothing was sent to it`);
  });
});

let ctx: TestCtx;

beforeAll(async () => {
  ctx = await createTestApp();
  await seededContext(ctx, 2);
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

async function enableChannels() {
  await ctx.app.get(SettingsService).set('otp', {
    codeLength: 4,
    lifetimeMinutes: 10,
    maxAttempts: 5,
    resendWaitSeconds: 0,
    channels: { whatsapp: { enabled: true }, email: { enabled: true }, sms: { enabled: false } },
  });
}

async function personWithMobile(email: string) {
  const { eq } = await import('drizzle-orm');
  const [row] = await ctx.db
    .update(schema.users)
    .set({ mobile: `+${TEST_NUMBER}` })
    .where(eq(schema.users.email, email))
    .returning({ id: schema.users.id });
  return row!.id;
}

describe('a login code when the line is linked but the number is not allowed', () => {
  it('goes by email, and no row is written for the worker to send', async () => {
    // The app under test was built with no allowlist configured, which is the state this ships in.
    await enableChannels();
    await personWithMobile('owner1@zmarketeer.com');
    const sessions = ctx.app.get(WhatsAppSessionService);
    await sessions.markLinked({ me: { id: '201000000000:12@s.whatsapp.net' } }, '201000000000');
    const before = (await ctx.db.select().from(schema.whatsappOutbox)).length;

    const res = await request(ctx.http()).post('/v1/auth/login-code').send({ email: 'owner1@zmarketeer.com' });
    expect(res.status, String(res.text).slice(0, 300)).toBe(202);
    // The line is up, the channel is on, the person has a number - and the code still goes by email, because
    // that number is not on the list.
    expect(res.body.channel).toBe('email');
    expect((await ctx.db.select().from(schema.whatsappOutbox)).length).toBe(before);
  });
});
