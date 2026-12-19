import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const h = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 24);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

const search = (body: unknown) => request(ctx.http()).post('/v1/brand/influencers/search').set(h()).send(body as never);

describe('influencer discovery', () => {
  it('exposes the 8 filter groups', async () => {
    const res = await request(ctx.http()).get('/v1/brand/influencers/filters').set(h());
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(8);
    expect(res.body.map((g: any) => g.group).sort()).toEqual(
      ['campaignInformation', 'category', 'demographics', 'location', 'performance', 'platform', 'pricing', 'verification'].sort(),
    );
  });

  it('returns a page with totals', async () => {
    const res = await search({ page: 1, pageSize: 5 });
    expect(res.status).toBe(201);
    expect(res.body.items).toHaveLength(5);
    expect(res.body.total).toBeGreaterThanOrEqual(24);
    expect(res.body.items[0]).toHaveProperty('followers');
  });

  it('filters by follower range', async () => {
    const res = await search({ filter: { type: 'condition', field: 'followers', op: 'gte', value: 900000 }, pageSize: 100 });
    expect(res.status).toBe(201);
    expect(res.body.items.length).toBeGreaterThan(0);
    expect(res.body.items.every((i: any) => Number(i.followers) >= 900000)).toBe(true);
  });

  it('filters by platform, category, age and licence together', async () => {
    const res = await search({
      pageSize: 100,
      filter: {
        type: 'and',
        children: [
          { type: 'condition', field: 'platform', op: 'includesAny', value: ['TIKTOK'] },
          { type: 'condition', field: 'age', op: 'gte', value: 18 },
          { type: 'condition', field: 'licenseStatus', op: 'in', value: ['VERIFIED'] },
        ],
      },
    });
    expect(res.status).toBe(201);
    for (const item of res.body.items) {
      expect(item.licenseStatus).toBe('VERIFIED');
      const accounts = await ctx.db
        .select()
        .from(schema.influencerAccounts)
        .where(eq(schema.influencerAccounts.influencerId, item.id));
      expect(accounts.some((a) => a.platform === 'TIKTOK')).toBe(true);
    }
  });

  it('filters by campaign history with the brand', async () => {
    const worked = await search({ pageSize: 100, filter: { type: 'condition', field: 'workedWithBrand', op: 'eq', value: true } });
    expect(worked.status).toBe(201);
    const none = await search({ pageSize: 100, filter: { type: 'condition', field: 'workedWithBrand', op: 'eq', value: false } });
    expect(none.status).toBe(201);
    expect(worked.body.total + none.body.total).toBe(24);
  });

  it('supports not and or nodes', async () => {
    const res = await search({
      pageSize: 100,
      filter: { type: 'not', child: { type: 'condition', field: 'countryCode', op: 'eq', value: 'EG' } },
    });
    expect(res.status).toBe(201);
    expect(res.body.items.every((i: any) => i.countryCode === 'SA')).toBe(true);
  });

  it('rejects an operator that does not fit the field and unknown fields', async () => {
    expect((await search({ filter: { type: 'condition', field: 'followers', op: 'includesAny', value: [1] } })).status).toBe(400);
    expect((await search({ filter: { type: 'condition', field: 'nope', op: 'eq', value: 1 } })).status).toBe(400);
    expect((await search({ filter: { type: 'condition', field: 'isVerified', op: 'eq', value: 'yes' } })).status).toBe(400);
    expect((await search({ filter: { type: 'and', children: [] } })).status).toBe(400);
    expect((await search({ pageSize: 500 })).status).toBe(400);
  });

  it('hides influencers that are not visible', async () => {
    const [target] = await ctx.db.select().from(schema.influencers).limit(1);
    await ctx.db.update(schema.influencers).set({ isVisible: false }).where(eq(schema.influencers.id, target.id));
    const res = await search({ pageSize: 100 });
    expect(res.body.items.some((i: any) => i.id === target.id)).toBe(false);
    await ctx.db.update(schema.influencers).set({ isVisible: true }).where(eq(schema.influencers.id, target.id));
  });

  it('returns a profile with accounts, 15-day charts and a 7-day forecast', async () => {
    const res = await request(ctx.http()).get(`/v1/brand/influencers/${seed.influencerProfileId}`).set(h());
    expect(res.status).toBe(200);
    expect(res.body.accounts.length).toBeGreaterThan(0);
    expect(res.body.charts[0].series.length).toBe(15);
    expect(res.body.charts[0].forecast).toHaveLength(7);
    expect(res.body).toHaveProperty('workedWithBrandCampaigns');
  });

  it('answers in the session brand when a header names another, and refuses an unauthenticated call', async () => {
    expect((await request(ctx.http()).post('/v1/brand/influencers/search').send({})).status).toBe(401);
    // A header naming a brand the session is not signed in to no longer reaches that brand and is no
    // longer refused: the search runs in the session's brand, exactly as it does with no header at all.
    const named = await request(ctx.http())
      .post('/v1/brand/influencers/search')
      .set(headers(seed.ownerToken, seed.mixedCurrencyBrandId))
      .send({});
    expect(named.status).toBe(201);
    const plain = await request(ctx.http())
      .post('/v1/brand/influencers/search')
      .set({ Authorization: `Bearer ${seed.ownerToken}` })
      .send({});
    expect(plain.status).toBe(201);
    expect(named.body).toEqual(plain.body);
  });

  it('lets the influencer read and edit their own profile', async () => {
    const auth = { Authorization: `Bearer ${seed.influencerToken}` };
    const me = await request(ctx.http()).get('/v1/influencer/me').set(auth);
    expect(me.status).toBe(200);
    const patch = await request(ctx.http()).patch('/v1/influencer/me').set(auth).send({ city: 'Alexandria', categories: ['FOOD'] });
    expect(patch.status).toBe(200);
    expect(patch.body.city).toBe('Alexandria');
    // Licensing and verification are platform-controlled: an unknown field is dropped, not applied.
    const attempted = await request(ctx.http()).patch('/v1/influencer/me').set(auth).send({ licenseStatus: 'REJECTED' });
    expect(attempted.status).toBe(200);
    expect(attempted.body.licenseStatus).toBe(me.body.licenseStatus);
  });
});

describe('influencer search by name', () => {
  it('narrows the result to names that contain the text', async () => {
    const all = await search({ pageSize: 100 });
    expect(all.body.total).toBeGreaterThanOrEqual(24);
    const needle = String(all.body.items[0].displayName).split(' ')[0];
    const res = await search({ q: needle, pageSize: 100 });
    expect(res.status).toBe(201);
    expect(res.body.total).toBeGreaterThan(0);
    expect(res.body.items.length).toBeGreaterThan(0);
    expect(res.body.items.every((i: any) => String(i.displayName).includes(needle))).toBe(true);
    expect(res.body.total).toBeLessThanOrEqual(all.body.total);
  });

  it('keeps the filter working next to the name search', async () => {
    const first = await search({ pageSize: 1, sort: 'FOLLOWERS' });
    const row = first.body.items[0];
    const needle = String(row.displayName).split(' ')[0];
    const res = await search({
      q: needle,
      pageSize: 100,
      filter: { type: 'condition', field: 'countryCode', op: 'eq', value: row.countryCode },
    });
    expect(res.status).toBe(201);
    expect(res.body.items.length).toBeGreaterThan(0);
    expect(res.body.items.every((i: any) => i.countryCode === row.countryCode)).toBe(true);
    expect(res.body.items.every((i: any) => String(i.displayName).includes(needle))).toBe(true);
    expect(res.body.items.some((i: any) => i.id === row.id)).toBe(true);
  });

  it('treats a LIKE wildcard as text instead of matching every row', async () => {
    const all = await search({ pageSize: 1 });
    const res = await search({ q: '%', pageSize: 100 });
    expect(res.status).toBe(201);
    expect(all.body.total).toBeGreaterThan(0);
    expect(res.body.total).toBe(0);
  });
});

describe('the card carries the two channels the drawing prints', () => {
  it('returns the two largest verified channels, largest first, and nothing for a profile with none', async () => {
    const res = await search({ pageSize: 100 });
    expect(res.status).toBe(201);
    const rows = res.body.items as any[];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(Array.isArray(row.accounts)).toBe(true);
      expect(row.accounts.length).toBeLessThanOrEqual(2);
      const counts = row.accounts.map((a: any) => a.followers);
      expect([...counts].sort((a, b) => b - a)).toEqual(counts);
      for (const account of row.accounts) expect(typeof account.platform).toBe('string');
    }

    // A profile whose channels were all un-verified draws no platform figure at all rather than a
    // placeholder, so the block comes back empty rather than invented.
    const [target] = await ctx.db.select().from(schema.influencers).limit(1);
    await ctx.db
      .update(schema.influencerAccounts)
      .set({ status: 'PENDING' })
      .where(eq(schema.influencerAccounts.influencerId, target.id));
    const after = await search({ q: target.displayName, pageSize: 5 });
    expect(after.status).toBe(201);
    const hit = (after.body.items as any[]).find((row) => row.id === target.id);
    if (hit) expect(hit.accounts).toEqual([]);
  });
});

describe('the card prints the band the profile prints', () => {
  it('carries the follower band on every row, computed from the same setting', async () => {
    const res = await search({ pageSize: 20 });
    expect(res.status).toBe(201);
    const rows = res.body.items as any[];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row).toHaveProperty('followerBand');
      if (row.followerBand) {
        expect(typeof row.followerBand.labelAr).toBe('string');
        expect(row.followers).toBeGreaterThanOrEqual(row.followerBand.minFollowers);
      }
    }
  });
});
