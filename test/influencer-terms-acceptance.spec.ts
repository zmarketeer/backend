import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq, sql } from 'drizzle-orm';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { DEFAULT_CMS_PAGES } from '../src/modules/cms/cms-defaults.js';

/**
 * An account that already exists giving its consent, once.
 *
 * Signup stamps the three terms columns inside its transaction and is the only writer there was, so every account
 * created before those columns existed has no acceptance and no route to record one. The influencer app drew the
 * consent screen and found no door behind it, and correctly refused to ship a tick box that would take a tap and
 * store nothing - a consent record that looks like evidence is worse than no record at all.
 *
 * What is held here:
 *
 * - the version she agreed to is checked against the page published *now*, so a stale app is told the terms moved
 *   instead of silently accepting text it never showed;
 * - both timestamps come from this server, and the answer is her profile, so the app unlocks from the server's own
 *   record rather than from its own optimism;
 * - it happens once per account: the per-account versus per-campaign question is unanswered, so the default
 *   stands and a second acceptance is refused rather than overwriting the first;
 * - a page that was never published is refused rather than recorded as a version nobody can look up.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
/** The version a real publish produced, which is the only version the route should accept. */
let publishedVersion: string;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 2);
  publishedVersion = await publishTermsPage(seed.adminToken);
}, 240_000);
afterAll(async () => {
  await ctx.close();
});

/**
 * Publish the terms page the way the console does - through the CMS routes, not by planting a document.
 *
 * This matters more than it looks. The bug this spec exists for was hidden by a fixture that wrote a document shape
 * the console cannot produce; a fixture that plants the published row by raw SQL repeats that mistake in a new form,
 * because it proves the reader against a document no publish path would ever write. So the page goes in through
 * `PUT .../draft` and `POST .../publish`, which is the path the schema validates and the console actually calls.
 *
 * The version is then read back from the public payload rather than hardcoded: the default document carries one, and
 * the point is that the number the app would send is the number the server will accept.
 */
async function publishTermsPage(adminToken: string): Promise<string> {
  const draft = await request(ctx.http())
    .put('/v1/admin/cms/pages/terms/ar/draft')
    .set({ Authorization: `Bearer ${adminToken}` })
    .send(DEFAULT_CMS_PAGES.terms.ar);
  expect(draft.status, JSON.stringify(draft.body)).toBe(200);
  const published = await request(ctx.http())
    .post('/v1/admin/cms/pages/terms/ar/publish')
    .set({ Authorization: `Bearer ${adminToken}` })
    .send({});
  expect(published.status, JSON.stringify(published.body)).toBe(200);
  const page = await request(ctx.http()).get('/v1/public/content/pages/terms?locale=ar');
  expect(page.status, JSON.stringify(page.body)).toBe(200);
  expect(typeof page.body.version).toBe('string');
  return page.body.version as string;
}

let counter = 0;
/** A brand-new influencer with no acceptance on record - the account this route exists for. */
async function freshInfluencer() {
  const email = `accept-${Date.now()}-${counter++}@example.test`;
  const res = await request(ctx.http()).post('/v1/auth/influencer-signup').send({
    email,
    password: 'correct-horse-battery',
    fullName: 'مؤثرة الشروط',
    countryCode: 'EG',
    city: 'الجيزة',
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const [row] = await ctx.db
    .select({ id: schema.influencers.id, acceptedAt: schema.influencers.termsAcceptedAt })
    .from(schema.influencers)
    .innerJoin(schema.users, eq(schema.users.id, schema.influencers.userId))
    .where(eq(schema.users.email, email));
  // The gap this card closes, asserted rather than assumed: signup without a tick records nothing.
  expect(row!.acceptedAt).toBeNull();
  return { token: res.body.accessToken as string, influencerId: row!.id };
}

const accept = (token: string, version: string) =>
  request(ctx.http()).post('/v1/influencer/me/terms').set({ Authorization: `Bearer ${token}` }).send({ version });

const stored = async (influencerId: string) => {
  const [row] = await ctx.db.select().from(schema.influencers).where(eq(schema.influencers.id, influencerId));
  return row!;
};

describe('accepting the published terms', () => {
  it('records the version published now, both timestamps from this server, and answers with her profile', async () => {
    const { token, influencerId } = await freshInfluencer();

    const before = Date.now();
    const res = await accept(token, publishedVersion);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const row = await stored(influencerId);
    expect(row.termsVersion).toBe(publishedVersion);
    expect(row.termsAcceptedAt).not.toBeNull();
    expect(row.termsReceivedAt).not.toBeNull();
    // The server's clock, not the client's: nothing in the request carried a time.
    expect(row.termsAcceptedAt!.getTime()).toBeGreaterThanOrEqual(before - 1_000);
    expect(row.termsAcceptedAt!.getTime()).toBeLessThanOrEqual(Date.now() + 1_000);
    expect(row.termsReceivedAt!.getTime()).toBe(row.termsAcceptedAt!.getTime());

    // The answer is the read's own shape, so the app unlocks from the record it just made.
    expect(res.body.termsVersion).toBe(publishedVersion);
    expect(res.body.termsAcceptedAt).not.toBeNull();
    expect(res.body.id).toBe(influencerId);
  });

  it('refuses a version that is no longer the published one, and writes nothing', async () => {
    const { token, influencerId } = await freshInfluencer();

    const res = await accept(token, `${publishedVersion}-stale`);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('TERMS_VERSION_STALE');

    const row = await stored(influencerId);
    expect(row.termsAcceptedAt).toBeNull();
    expect(row.termsVersion).toBeNull();
  });

  it('refuses a second acceptance and keeps the first record intact', async () => {
    const { token, influencerId } = await freshInfluencer();

    expect((await accept(token, publishedVersion)).status).toBe(200);
    const first = await stored(influencerId);

    // Even with the version that is published right now: the record already exists, so there is nothing to add.
    const second = await accept(token, publishedVersion);
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('TERMS_ALREADY_ACCEPTED');

    const after = await stored(influencerId);
    expect(after.termsAcceptedAt!.getTime()).toBe(first.termsAcceptedAt!.getTime());
    expect(after.termsVersion).toBe(publishedVersion);
  });

  it('refuses when no terms page is published, rather than recording a version nobody can look up', async () => {
    await ctx.db.execute(sql`delete from cms_pages where page_key = 'terms' and locale = 'ar'`);
    const { token, influencerId } = await freshInfluencer();

    const res = await accept(token, publishedVersion);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('TERMS_NOT_PUBLISHED');
    expect((await stored(influencerId)).termsAcceptedAt).toBeNull();
  });
});

describe('the published version, where a client can read it', () => {
  it('is a field on the public page payload, computed by the server rather than parsed by the client', async () => {
    // Published again through the real path: the test above deletes the page, and this one is about a page that exists.
    const version = await publishTermsPage(seed.adminToken);
    const res = await request(ctx.http()).get('/v1/public/content/pages/terms?locale=ar');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // One field the server computed, next to the document it came from: the app must not have to know that the
    // version lives inside `content`, because the day it moves, a client parsing the document keeps reading the old
    // path and posts a version the server refuses forever.
    expect(res.body.version).toBe(version);
    expect((res.body.content as { version: string }).version).toBe(version);
  });

  it('is null, not absent, when the published document carries no version at all', async () => {
    await ctx.db.execute(sql`
      insert into cms_pages (page_key, locale, draft, published, published_at)
      values ('terms', 'ar', '{}'::jsonb,
        ${JSON.stringify({ metaTitle: 'الشروط والأحكام', metaDescription: 'الشروط', content: { body: 'no version here' } })}::jsonb,
        now())
      on conflict (page_key, locale) do update
        set published = excluded.published, published_at = excluded.published_at
    `);
    const res = await request(ctx.http()).get('/v1/public/content/pages/terms?locale=ar');
    expect(res.status).toBe(200);
    expect(res.body.version).toBeNull();
  });
});
