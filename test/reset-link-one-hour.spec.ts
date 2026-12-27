import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { schema } from '../src/db/db.js';
import { RESET_LINK_MINUTES, resetLinkExpired, resetLinkMinutes } from '../src/modules/auth/auth.service.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * The reset link lives one hour.
 *
 * The instruction was a product rule, not a preference: the link expires after an hour. Three things have to hold
 * for that to be true rather than written down:
 *
 * 1. the rule is a ceiling in code, so a settings value cannot lengthen it;
 * 2. a link issued under an older, longer setting dies on the new clock - the earlier of the expiry written on the
 *    row and the hour counted from the row's own creation;
 * 3. the figure the mail and the page quote is the figure the row enforces.
 *
 * The boundary is driven with real times rather than by editing a stored timestamp, because the boundary is the
 * thing being fixed: fifty-nine minutes is alive, sixty-one is not.
 */
let ctx: TestCtx;

beforeAll(async () => {
  ctx = await createTestApp();
  await seededContext(ctx);
}, 60000);

afterAll(async () => {
  await ctx.close();
});

const minutes = (n: number) => n * 60 * 1000;

describe('the hour, as a rule', () => {
  it('caps a longer setting instead of honouring it', () => {
    expect(RESET_LINK_MINUTES).toBe(60);
    expect(resetLinkMinutes(1440)).toBe(60);
    expect(resetLinkMinutes(120)).toBe(60);
  });

  it('lets an operator shorten it, because a shorter link breaks nothing', () => {
    expect(resetLinkMinutes(30)).toBe(30);
    expect(resetLinkMinutes(1)).toBe(1);
  });
});

describe('the boundary', () => {
  const issued = new Date('2026-12-27T20:00:00.000Z');
  const row = { createdAt: issued, expiresAt: new Date(issued.getTime() + minutes(1440)) };

  it('is alive at fifty-nine minutes', () => {
    expect(resetLinkExpired(row, new Date(issued.getTime() + minutes(59)))).toBe(false);
  });

  it('is dead at sixty-one minutes, even though the row was written with a day on it', () => {
    // This is the existing-token rule: a link issued while the setting allowed a day still dies at its hour.
    expect(resetLinkExpired(row, new Date(issued.getTime() + minutes(61)))).toBe(true);
  });

  it('is dead at exactly the hour, because a link that is still open at its own limit is not a limit', () => {
    expect(resetLinkExpired(row, new Date(issued.getTime() + minutes(60)))).toBe(true);
  });

  it('still honours a row that expires sooner than the rule', () => {
    const short = { createdAt: issued, expiresAt: new Date(issued.getTime() + minutes(30)) };
    expect(resetLinkExpired(short, new Date(issued.getTime() + minutes(31)))).toBe(true);
    expect(resetLinkExpired(short, new Date(issued.getTime() + minutes(29)))).toBe(false);
  });
});

describe('the routes', () => {
  it('quotes the hour and stores a row that dies at it', async () => {
    const [user] = await ctx.db
      .select({ id: schema.users.id, email: schema.users.email })
      .from(schema.users)
      .where(eq(schema.users.role, 'INFLUENCER'))
      .limit(1);

    const asked = await request(ctx.http()).post('/v1/auth/forgot-password').send({ email: user.email });
    expect(asked.status).toBe(202);
    expect(asked.body.resetMinutes).toBe(60);

    const [row] = await ctx.db
      .select({
        createdAt: schema.passwordResetTokens.createdAt,
        expiresAt: schema.passwordResetTokens.expiresAt,
      })
      .from(schema.passwordResetTokens)
      .where(eq(schema.passwordResetTokens.userId, user.id))
      .orderBy(schema.passwordResetTokens.createdAt)
      .limit(1);
    expect(row).toBeTruthy();
    const life = (row.expiresAt.getTime() - row.createdAt.getTime()) / 60000;
    expect(Math.round(life)).toBe(60);
  });

  it('refuses a link the rule has already closed, and says only that it is invalid', async () => {
    const [user] = await ctx.db
      .select({ id: schema.users.id, email: schema.users.email })
      .from(schema.users)
      .where(eq(schema.users.role, 'ORG_OWNER'))
      .limit(1);

    // A token issued by the old, longer setting: a day on the row, and created two hours ago.
    const raw = 'x'.repeat(48);
    const createdAt = new Date(Date.now() - minutes(120));
    await ctx.db.insert(schema.passwordResetTokens).values({
      userId: user.id,
      tokenHash: createHash('sha256').update(raw).digest('hex'),
      createdAt,
      expiresAt: new Date(createdAt.getTime() + minutes(1440)),
    });

    const check = await request(ctx.http()).get('/v1/auth/reset-password/check').query({ token: raw });
    expect(check.status).toBe(410);
    expect(check.body.status).toBe('expired');

    const spend = await request(ctx.http()).post('/v1/auth/reset-password').send({ token: raw, newPassword: 'new-password-123' });
    expect(spend.status).toBe(400);
    // The same words an unknown token gets: a refusal must not tell a caller which links exist.
    expect(spend.body.message).toMatch(/invalid or has expired/i);
  });
});
