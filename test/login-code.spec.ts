import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { CapturingTransport, MAIL_TRANSPORT } from '../src/mail/mail.service.js';

/**
 * The login code, end to end through the routes the app calls. The code is never read out of the
 * database - it cannot be, it is stored as a hash - so the test reads it from the captured mail, which
 * is exactly what the person would receive.
 */
let ctx: TestCtx;
let mail: CapturingTransport;

const codeFromLastMail = () => {
  const last = mail.sent[mail.sent.length - 1];
  const match = /(\d{4,8})/.exec(last.text);
  if (!match) throw new Error('no code in the mail');
  return match[1];
};

beforeAll(async () => {
  ctx = await createTestApp();
  await seededContext(ctx, 2);
  mail = ctx.app.get<CapturingTransport>(MAIL_TRANSPORT);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('signing in with a code', () => {
  it('sends a code by email and exchanges it for tokens', async () => {
    const asked = await request(ctx.http()).post('/v1/auth/login-code').send({ email: 'influencer1@example.com' });
    expect(asked.status).toBe(202);
    expect(asked.body.channel).toBe('email');
    expect(mail.sent.length).toBeGreaterThan(0);
    const code = codeFromLastMail();

    const signedIn = await request(ctx.http()).post('/v1/auth/login-code/verify').send({ email: 'influencer1@example.com', code });
    expect(signedIn.status).toBe(200);
    expect(typeof signedIn.body.accessToken).toBe('string');
  });

  it('refuses a wrong code, says how many tries are left, and never accepts the code twice', async () => {
    await request(ctx.http()).post('/v1/auth/login-code').send({ email: 'owner1@zmarketeer.com' });
    const code = codeFromLastMail();

    const wrong = await request(ctx.http()).post('/v1/auth/login-code/verify').send({ email: 'owner1@zmarketeer.com', code: '0000' === code ? '1111' : '0000' });
    expect(wrong.status).toBe(401);
    expect(wrong.body.code).toBe('OTP_WRONG');
    expect(wrong.body.attemptsLeft).toBe(4);

    const ok = await request(ctx.http()).post('/v1/auth/login-code/verify').send({ email: 'owner1@zmarketeer.com', code });
    expect(ok.status).toBe(200);

    // Single use: the same code cannot sign in a second time.
    const again = await request(ctx.http()).post('/v1/auth/login-code/verify').send({ email: 'owner1@zmarketeer.com', code });
    expect(again.status).toBe(401);
  });

  it('refuses a second request inside the resend wait', async () => {
    const first = await request(ctx.http()).post('/v1/auth/login-code').send({ email: 'staff1@zmarketeer.com' });
    expect(first.status).toBe(202);
    const second = await request(ctx.http()).post('/v1/auth/login-code').send({ email: 'staff1@zmarketeer.com' });
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('OTP_RESEND_TOO_SOON');
    expect(second.body.retryAfterSeconds).toBeGreaterThan(0);
  });

  it('answers the same way for an address with no account', async () => {
    const unknown = await request(ctx.http()).post('/v1/auth/login-code').send({ email: 'nobody@example.test' });
    expect(unknown.status).toBe(202);
    expect(unknown.body.accepted).toBe(true);
    expect(unknown.body.channel).toBeNull();
  });
});
