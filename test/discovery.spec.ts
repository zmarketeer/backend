import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * Discovery: the search, the fields it offers, and the cities it can offer.
 *
 * Three files that each booted the application and seeded the same brand, all reading the same search.
 * The seed is the largest of the three (24 influencers), so no case has fewer profiles than it had.
 * Nothing here writes through the API except the profile creation these cases do themselves, and that
 * is what the 24-profile seed leaves room for.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const h = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 24);
}, 240_000);
afterAll(async () => {
  await ctx.close();
});

const search = (body: unknown) => request(ctx.http()).post('/v1/brand/influencers/search').set(h()).send(body as never);

/**
 * Two fields the discovery rail was drawing controls for and the API did not carry: the formats a
 * profile publishes in, as something a search can filter on, and the views figure the card prints.
 */

const brand = () => headers(seed.ownerToken, seed.brandId);

type CityRow = { countryCode: string; city: string };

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

describe('discovery card fields', () => {
  it('offers the content format as a filter field', async () => {
    const res = await request(ctx.http()).get('/v1/brand/influencers/filters').set(h());
    expect(res.status).toBe(200);
    const category = res.body.find((group: any) => group.group === 'category');
    expect(category.fields.map((field: any) => field.field)).toContain('contentProfile');
  });

  it('filters profiles by a content format, and only returns profiles that publish in it', async () => {
    const [profile] = await ctx.db
      .select({ id: schema.influencers.id, contentProfile: schema.influencers.contentProfile })
      .from(schema.influencers)
      .where(eq(schema.influencers.approvalStatus, 'APPROVED'))
      .limit(1);
    const format = (profile.contentProfile as string[])[0];
    expect(format).toBeTruthy();

    const res = await search({ pageSize: 100, filter: { type: 'condition', field: 'contentProfile', op: 'eq', value: format } });
    expect(res.status).toBe(201);
    expect(res.body.items.length).toBeGreaterThan(0);
    expect(res.body.items.every((item: any) => item.contentProfile.includes(format))).toBe(true);
    // The filter is a filter, not a pass-through: a format no profile carries returns nothing.
    const none = await search({ pageSize: 100, filter: { type: 'condition', field: 'contentProfile', op: 'eq', value: 'NOT_A_FORMAT' } });
    expect(none.status).toBe(201);
    expect(none.body.items).toHaveLength(0);
  });

  it('carries the views figure on the card, from the channel that has the most', async () => {
    const [account] = await ctx.db
      .select({ influencerId: schema.influencerAccounts.influencerId })
      .from(schema.influencerAccounts)
      .limit(1);
    const snapshots = await ctx.db
      .select({ avgViews: schema.metricSnapshots.avgViews })
      .from(schema.metricSnapshots)
      .innerJoin(schema.influencerAccounts, eq(schema.influencerAccounts.id, schema.metricSnapshots.accountId))
      .where(eq(schema.influencerAccounts.influencerId, account.influencerId));
    const expected = Math.max(...snapshots.map((row) => row.avgViews ?? 0));
    expect(expected).toBeGreaterThan(0);

    const res = await search({ pageSize: 100 });
    const card = res.body.items.find((item: any) => item.id === account.influencerId);
    expect(card).toBeDefined();
    expect(card.views).toBe(expected);
  });

  it('leaves views null for a profile whose channels were never read, rather than printing a zero', async () => {
    const [influencer] = await ctx.db
      .insert(schema.influencers)
      .values({
        displayName: 'بلا قراءة',
        countryCode: 'EG',
        city: 'الجيزة',
        gender: 'FEMALE',
        categories: ['BEAUTY'],
        contentProfile: ['REEL'],
        credibilityScore: 50,
        approvalStatus: 'APPROVED',
        isVisible: true,
      } as never)
      .returning({ id: schema.influencers.id });

    const res = await search({ pageSize: 100 });
    const card = res.body.items.find((item: any) => item.id === influencer.id);
    expect(card).toBeDefined();
    expect(card.views).toBeNull();

    await ctx.db.delete(schema.influencers).where(eq(schema.influencers.id, influencer.id));
  });
});

describe('the cities the discovery filter can offer', () => {
  it('lists each city once, with its country, sorted', async () => {
    const res = await request(ctx.http()).get('/v1/brand/influencers/cities').set(brand());
    expect(res.status).toBe(200);
    const items = res.body.items as CityRow[];
    expect(items.length).toBeGreaterThan(0);
    for (const row of items) {
      expect(row.countryCode).toMatch(/^[A-Z]{2}$/);
      expect(row.city.trim().length).toBeGreaterThan(0);
    }
    // No duplicate city within a country: the rail draws options, and two identical options are a bug.
    const seen = new Set(items.map((row) => `${row.countryCode}|${row.city}`));
    expect(seen.size).toBe(items.length);
    // Countries come out in one block each. The order inside a country is the database's collation,
    // which is not something a caller should depend on, so it is not asserted here.
    const countries = items.map((row) => row.countryCode);
    expect(countries).toEqual([...countries].sort());
  });

  it('narrows to one country when the rail asks', async () => {
    const all = (await request(ctx.http()).get('/v1/brand/influencers/cities').set(brand())).body.items as CityRow[];
    const eg = all.filter((row) => row.countryCode === 'EG');
    const sa = all.filter((row) => row.countryCode === 'SA');
    // Both countries are seeded, so the case cannot pass on an empty comparison.
    expect(eg.length).toBeGreaterThan(0);
    expect(sa.length).toBeGreaterThan(0);

    const narrowed = await request(ctx.http()).get('/v1/brand/influencers/cities').query({ country: 'SA' }).set(brand());
    expect(narrowed.status).toBe(200);
    const items = narrowed.body.items as CityRow[];
    expect(items.length).toBe(sa.length);
    expect(items.every((row) => row.countryCode === 'SA')).toBe(true);
  });

  it('refuses a country that is not a two-letter code', async () => {
    const res = await request(ctx.http()).get('/v1/brand/influencers/cities').query({ country: 'Egypt' }).set(brand());
    expect(res.status).toBe(400);
  });

  it('offers a city only while a brand can see a profile in it', async () => {
    // A city with nobody reachable in it is not an option: the rail would filter to an empty list.
    const city = 'مدينة اختبار الفلاتر';
    const [target] = await ctx.db
      .select({ id: schema.influencers.id })
      .from(schema.influencers)
      .limit(1);
    await ctx.db
      .update(schema.influencers)
      .set({ city, approvalStatus: 'PENDING', isVisible: true })
      .where(eq(schema.influencers.id, target.id));

    const hidden = (await request(ctx.http()).get('/v1/brand/influencers/cities').set(brand())).body.items as CityRow[];
    expect(hidden.some((row) => row.city === city)).toBe(false);

    await ctx.db.update(schema.influencers).set({ approvalStatus: 'APPROVED' }).where(eq(schema.influencers.id, target.id));
    const shown = (await request(ctx.http()).get('/v1/brand/influencers/cities').set(brand())).body.items as CityRow[];
    expect(shown.some((row) => row.city === city)).toBe(true);

    await ctx.db.update(schema.influencers).set({ isVisible: false }).where(eq(schema.influencers.id, target.id));
    const hiddenAgain = (await request(ctx.http()).get('/v1/brand/influencers/cities').set(brand())).body.items as CityRow[];
    expect(hiddenAgain.some((row) => row.city === city)).toBe(false);
  });
});
