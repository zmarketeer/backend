import { createHash, randomBytes } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { PASSWORD_MIN_LENGTH, passwordProblem } from '../src/common/password.js';
import { schema } from '../src/db/db.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * The password rule the reset and change-password forms draw, enforced where it counts.
 *
 * Length, not character classes: NIST SP 800-63B advises against composition rules because they push people towards
 * predictable substitutions, and a long password nobody has to transform is both stronger and easier to keep. The
 * design draws four ticks; this is a deliberate divergence from that frame, and each refusal below names the check
 * that failed so the screen can say which one rather than "weak password".
 */
const OWNER = { email: 'owner1@zmarketeer.com', fullName: 'أحمد زيدان' };

describe('the password rule', () => {
  it('accepts a long password with nothing clever in it', () => {
    expect(passwordProblem('test-seed-password-1', OWNER)).toBeNull();
    expect(passwordProblem('correct horse battery staple', OWNER)).toBeNull();
  });

  it('refuses anything shorter than the floor, and says the number', () => {
    expect(passwordProblem('a'.repeat(PASSWORD_MIN_LENGTH - 1), OWNER)).toContain(String(PASSWORD_MIN_LENGTH));
    expect(passwordProblem('a1b2c3d4e5f', OWNER)).not.toBeNull();
  });

  it('refuses one character repeated, however long', () => {
    expect(passwordProblem('a'.repeat(30), OWNER)).toContain('متكرر');
  });

  it('refuses the common ones', () => {
    expect(passwordProblem('Password1234', OWNER)).toContain('شيوعًا');
    expect(passwordProblem('qwerty123456', OWNER)).toContain('شيوعًا');
  });

  it('refuses a password containing the account’s own address or name', () => {
    expect(passwordProblem('owner1-is-my-password', OWNER)).toContain('بريدك');
    expect(passwordProblem('this-is-أحمد-again', OWNER)).toContain('اسمك');
  });

  it('checks nothing it was not given: an unknown account only gets the rules that need no account', () => {
    expect(passwordProblem('a-long-password-here', {})).toBeNull();
    expect(passwordProblem('short', {})).toContain(String(PASSWORD_MIN_LENGTH));
  });
});

/**
 * The rule as a person meets it: through the route, in the shape a screen draws.
 *
 * The unit tests above say the function works. They say nothing about whether the route returns it with a field the
 * form can mark and a sentence it can show - and that is the part the console depends on.
 */
describe('through the reset route', () => {
  let ctx: TestCtx;

  beforeAll(async () => {
    ctx = await createTestApp();
    await seededContext(ctx);
  }, 60000);

  afterAll(async () => {
    await ctx.close();
  });

  async function tokenFor(userId: string) {
    // Unique per call: the token hash is unique in the table, and two tests must not share one.
    const raw = `r${randomBytes(24).toString('hex')}`;
    await ctx.db.insert(schema.passwordResetTokens).values({
      userId,
      tokenHash: createHash('sha256').update(raw).digest('hex'),
      expiresAt: new Date(Date.now() + 30 * 60 * 1000),
    });
    return raw;
  }

  it('refuses a short password with a 400, the field, and the Arabic sentence naming the check', async () => {
    const [user] = await ctx.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.role, 'ORG_OWNER')).limit(1);
    const answer = await request(ctx.http()).post('/v1/auth/reset-password').send({ token: await tokenFor(user.id), newPassword: 'short-one' });

    expect(answer.status).toBe(400);
    expect(answer.body.code).toBe('PASSWORD_REJECTED');
    expect(answer.body.issues?.[0]?.path).toEqual(['newPassword']);
    expect(answer.body.issues?.[0]?.message).toContain('12');
  });

  it('accepts a password that clears the rule, and the new password then signs in', async () => {
    const [user] = await ctx.db
      .select({ id: schema.users.id, email: schema.users.email })
      .from(schema.users)
      .where(eq(schema.users.role, 'ORG_OWNER'))
      .limit(1);
    const answer = await request(ctx.http()).post('/v1/auth/reset-password').send({ token: await tokenFor(user.id), newPassword: 'a-fresh-password-42' });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);

    const login = await request(ctx.http()).post('/v1/auth/login').send({ email: user.email, password: 'a-fresh-password-42' });
    expect(login.status, JSON.stringify(login.body)).toBe(200);
  });
});
