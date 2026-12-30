import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq, sql } from 'drizzle-orm';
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

/**
 * A terms page published at a known moment, so the version a signup records is not a property of the seed.
 *
 * Written with raw SQL because the column holds a whole page document and this only needs its `version`.
 * The shape is the one the console publishes - `version` inside `content` - because a fixture that put it at the
 * root would pass against a reader looking in the wrong place, and that is how every real signup came to record a
 * null version while the spec stayed green.
 */
async function publishTerms(version: string, publishedAt: string) {
  await ctx.db.execute(sql`
    insert into cms_pages (page_key, locale, draft, published, published_at)
    values ('terms', 'ar', '{}'::jsonb,
      ${JSON.stringify({ metaTitle: 'الشروط والأحكام', metaDescription: 'الشروط', content: { version } })}::jsonb,
      ${publishedAt}::timestamptz)
    on conflict (page_key, locale) do update
      set published = excluded.published, published_at = excluded.published_at
  `);
}

const signup = (payload: Record<string, unknown>) =>
  request(ctx.http()).post('/v1/auth/influencer-signup').send(payload);

const profileOf = async (email: string) => {
  const [row] = await ctx.db
    .select({
      termsAcceptedAt: schema.influencers.termsAcceptedAt,
      termsReceivedAt: schema.influencers.termsReceivedAt,
      termsVersion: schema.influencers.termsVersion,
    })
    .from(schema.influencers)
    .innerJoin(schema.users, eq(schema.users.id, schema.influencers.userId))
    .where(eq(schema.users.email, email));
  return row;
};

describe('the consent a signup carries', () => {
  it('stores the moment she ticked the box, when it arrived, and the version published at that moment', async () => {
    await publishTerms('v-2026-12-20', '2026-12-20T00:00:00Z');
    const ticked = '2026-12-28T14:00:00.000Z';
    const payload = body({ termsAcceptedAt: ticked });

    const before = Date.now();
    const res = await signup(payload);
    expect(res.status).toBe(201);

    const row = await profileOf(payload.email);
    // The claim is kept as the claim it is: what her device said when she ticked the box.
    expect(row?.termsAcceptedAt?.toISOString()).toBe(ticked);
    // And beside it, when this server received it, from its own clock.
    expect(row?.termsReceivedAt).not.toBeNull();
    expect(row!.termsReceivedAt!.getTime()).toBeGreaterThanOrEqual(before - 1_000);
    expect(row!.termsReceivedAt!.getTime()).toBeLessThanOrEqual(Date.now() + 1_000);
    // The version is the one published, read from the page rather than from a constant.
    expect(row?.termsVersion).toBe('v-2026-12-20');
  });

  it('does not let a device clock in the future move the record', async () => {
    // A phone set to 2036, or a request typed by hand. The claim is stored as made - it is not this server's job to
    // call her a liar - but the receipt time and the version come from here, so the record cannot be dragged into
    // the future and cannot be bound to a text that does not exist yet.
    await publishTerms('v-2026-12-20', '2026-12-20T00:00:00Z');
    const payload = body({ termsAcceptedAt: '2036-01-01T00:00:00.000Z' });

    const res = await signup(payload);
    expect(res.status).toBe(201);

    const row = await profileOf(payload.email);
    expect(row?.termsAcceptedAt?.toISOString()).toBe('2036-01-01T00:00:00.000Z');
    expect(row!.termsReceivedAt!.getTime()).toBeLessThan(Date.now() + 60_000);
    expect(row?.termsVersion).toBe('v-2026-12-20');
  });

  it('records a claim made before the published version existed, rather than resolving it silently', async () => {
    // She claims to have accepted on 1 December; the text she would have accepted was published on the 20th. The
    // pair is what makes that visible - the claim is hers, the version is this server's - and the API records both
    // instead of picking one and quietly producing a clean-looking row.
    await publishTerms('v-2026-12-20', '2026-12-20T00:00:00Z');
    const payload = body({ termsAcceptedAt: '2026-12-01T09:00:00.000Z' });

    const res = await signup(payload);
    expect(res.status).toBe(201);

    const row = await profileOf(payload.email);
    expect(row?.termsAcceptedAt?.toISOString()).toBe('2026-12-01T09:00:00.000Z');
    expect(row?.termsVersion).toBe('v-2026-12-20');
    expect(row!.termsReceivedAt!.getTime()).toBeGreaterThan(row!.termsAcceptedAt!.getTime());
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
