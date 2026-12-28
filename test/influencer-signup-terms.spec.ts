import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { and, eq, sql } from 'drizzle-orm';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * The terms she agreed to, recorded when she creates the account.
 *
 * The app has drawn the consent box and refused to submit until it is ticked since 26 December, and its payload
 * has carried the moment she ticked it ever since - and nothing on this side stored it, because the signup schema
 * did not name the field and zod drops what it is not told about. Every account created before this has nothing
 * that proves anybody read the terms.
 *
 * Two things are held here:
 *
 * - the time she sent is stored as she sent it, with the version of the terms page that was published at that
 *   moment beside it, because a time alone cannot say which text was accepted;
 * - a signup that carries no acceptance stores nothing rather than a convenient `now()`. Writing a date nobody
 *   gave is the same class of mistake as a forged acceptance, and it is the row a dispute would read as evidence.
 */
let ctx: TestCtx;

beforeAll(async () => {
  ctx = await createTestApp();
  // The seed is not read here - a signup creates its own person - but the app needs a database with the
  // reference rows it validates against, and that is what this gives it.
  await seededContext(ctx, 2);
}, 240_000);
afterAll(async () => {
  await ctx.close();
});

let counter = 0;
const body = (overrides: Record<string, unknown> = {}) => ({
  email: `terms-${Date.now()}-${counter++}@example.test`,
  password: 'correct-horse-battery',
  fullName: 'مؤثرة الشروط',
  countryCode: 'EG',
  city: 'الجيزة',
  ...overrides,
});

const signup = (payload: Record<string, unknown>) =>
  request(ctx.http()).post('/v1/auth/influencer-signup').send(payload);

const profileOf = async (email: string) => {
  const [row] = await ctx.db
    .select({
      termsAcceptedAt: schema.influencers.termsAcceptedAt,
      termsVersion: schema.influencers.termsVersion,
    })
    .from(schema.influencers)
    .innerJoin(schema.users, eq(schema.users.id, schema.influencers.userId))
    .where(eq(schema.users.email, email));
  return row;
};

describe('the consent a signup carries', () => {
  it('stores the moment she ticked the box, and the version of the terms published at that moment', async () => {
    const ticked = '2026-12-28T14:00:00.000Z';
    const payload = body({ termsAcceptedAt: ticked });

    const res = await signup(payload);
    expect(res.status).toBe(201);

    const row = await profileOf(payload.email);
    expect(row?.termsAcceptedAt?.toISOString()).toBe(ticked);

    // The version is read from the published terms page rather than from a constant, so the expectation is the
    // page's own version rather than a number written into this test. When nothing is published it is null, and
    // that is what the account records: an unknown version is better than a wrong one.
    const [terms] = await ctx.db
      .select({ version: sql<string | null>`${schema.cmsPages.published} ->> 'version'` })
      .from(schema.cmsPages)
      .where(and(eq(schema.cmsPages.pageKey, 'terms'), eq(schema.cmsPages.locale, 'ar')));
    expect(row?.termsVersion).toBe(terms?.version ?? null);
  });

  it('records nothing when the signup carries no acceptance, rather than inventing one', async () => {
    const payload = body();
    const res = await signup(payload);
    expect(res.status).toBe(201);

    const row = await profileOf(payload.email);
    expect(row?.termsAcceptedAt).toBeNull();
    expect(row?.termsVersion).toBeNull();
  });

  it('refuses a value that is not an instant, and names the field', async () => {
    const res = await signup(body({ termsAcceptedAt: 'yesterday' }));

    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Validation failed');
    expect(res.body.issues.map((issue: { path: string[] }) => issue.path.join('.'))).toContain('termsAcceptedAt');
  });
});
