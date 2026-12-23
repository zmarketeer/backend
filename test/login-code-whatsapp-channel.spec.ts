import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { WhatsAppOutboxService } from '../src/modules/whatsapp/whatsapp-outbox.service.js';
import { WhatsAppSessionService } from '../src/modules/whatsapp/whatsapp-session.service.js';
import { SettingsService } from '../src/modules/platform/settings.service.js';

/**
 * The login code's first channel: the platform's own WhatsApp line (#325).
 *
 * The card's rules are the tests: WhatsApp first, then email; a channel that cannot send is not reported as
 * having sent; and when the line is down the refusal says so instead of accepting a code nobody will receive.
 * What is asserted here is the whole flow through the API, with the worker simulated - the transport's own
 * failure modes are pinned in `whatsapp-otp-transport.spec.ts`.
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

/** The card's order, switched on: WhatsApp first, then email. */
async function enableChannels() {
  await ctx.app.get(SettingsService).set('otp', {
    codeLength: 4,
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
    .where((await import('drizzle-orm')).eq(schema.users.email, email))
    .returning({ id: schema.users.id });
  return row!.id;
}

/** The worker, simulated: claim what is pending and mark it sent, the way the socket poll does. */
function startWorker(outbox: WhatsAppOutboxService) {
  let running = true;
  const loop = (async () => {
    while (running) {
      const rows = await outbox.claim('201000000000', 5);
      for (const row of rows) await outbox.markSent(row.id, 'wamid.TEST');
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  })();
  return async () => {
    running = false;
    await loop;
  };
}

describe('a login code when the WhatsApp line is not connected', () => {
  it('goes by email and says email, without writing a message nobody will answer', async () => {
    await enableChannels();
    await personWithMobile('owner1@zmarketeer.com');
    const outbox = ctx.app.get(WhatsAppOutboxService);
    const before = (await ctx.db.select().from(schema.whatsappOutbox)).length;

    const res = await request(ctx.http()).post('/v1/auth/login-code').send({ email: 'owner1@zmarketeer.com' });
    expect(res.status, String(res.text).slice(0, 300)).toBe(202);
    // The answer names the channel that actually carried it.
    expect(res.body.channel).toBe('email');
    expect((await ctx.db.select().from(schema.whatsappOutbox)).length).toBe(before);
    expect(outbox).toBeDefined();
  });
});

describe('a login code when the WhatsApp line is linked', () => {
  it('goes by WhatsApp, and the message is addressed to the person\'s own number', async () => {
    await enableChannels();
    const sessions = ctx.app.get(WhatsAppSessionService);
    await sessions.markLinked({ me: { id: '201000000000:12@s.whatsapp.net' } }, '201000000000');
    await personWithMobile('owner3@zmarketeer.com');
    const outbox = ctx.app.get(WhatsAppOutboxService);
    const stop = startWorker(outbox);

    try {
      const res = await request(ctx.http()).post('/v1/auth/login-code').send({ email: 'owner3@zmarketeer.com' });
      expect(res.status, String(res.text).slice(0, 300)).toBe(202);
      expect(res.body.channel).toBe('whatsapp');
    } finally {
      await stop();
    }

    const rows = await ctx.db.select().from(schema.whatsappOutbox);
    const mine = rows.filter((row) => row.conversationJid.startsWith(MOBILE.replace(/\D/g, '')));
    expect(mine.length).toBeGreaterThan(0);
    // The key names the line and the person and nothing else: a key is stored for 30 days, and a stored code is
    // a code someone can read. The code travels in the body, which is the message itself.
    expect(mine[0]!.idempotencyKey.startsWith('otp:')).toBe(true);
    expect(mine[0]!.idempotencyKey).not.toContain(mine[0]!.body);
    expect(mine[0]!.body).toMatch(/كود الدخول/);
    expect(mine[0]!.status).toBe('SENT');
  });
});
