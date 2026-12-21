import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * A window over the snapshot job's rows is read on the day that job wrote them.
 *
 * `metric_snapshots.day` is a calendar day in the operating zone (`runMetricsSnapshot` writes it with
 * `todayInOperatingZone`). Two readers took their window from Postgres `current_date`, which is the UTC day, so
 * for the first two hours of every Cairo night a "30-day" figure covered a 31st day - a number on a screen that
 * quietly meant something else. `utc-day-guard.spec.ts` cannot see this shape: the day is inside a SQL string,
 * not a `toISOString().slice(0, 10)`.
 *
 * The clock is pinned at 00:30 Cairo, where the operating day is the 20th and the UTC day is still the 19th.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 3);
}, 240_000);

afterAll(async () => {
  await ctx.close();
});

afterEach(() => {
  vi.useRealTimers();
});

/** 00:30 on the 20th in Cairo, while UTC is still the 19th. */
const pinToCairoMidnight = () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-19T22:30:00Z'));
};

/** A person with one verified channel and nothing else, so only the rows this test writes are in any window. */
async function personWithChannel() {
  const [influencer] = await ctx.db
    .insert(schema.influencers)
    .values({
      displayName: 'صاحبة نافذة',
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
  const [account] = await ctx.db
    .insert(schema.influencerAccounts)
    .values({
      influencerId: influencer.id,
      platform: 'INSTAGRAM',
      handle: `window-${Math.random().toString(36).slice(2, 8)}`,
      followers: 100,
      status: 'VERIFIED',
    } as never)
    .returning({ id: schema.influencerAccounts.id });
  return { influencerId: influencer.id, accountId: account.id };
}

describe('the card’s views window', () => {
  it('ends on the operating day, so a reading one day past it is outside the window', async () => {
    pinToCairoMidnight();
    const { influencerId, accountId } = await personWithChannel();
    // The operating day is 2026-12-20. Thirty days back is 2026-11-20: that row is in the window, and the one
    // before it is not - even though the UTC day (the 19th) would have put both of them inside.
    await ctx.db.insert(schema.metricSnapshots).values([
      { accountId, day: '2026-11-20', followers: 100, avgViews: 12_345 },
      { accountId, day: '2026-11-19', followers: 100, avgViews: 999_999 },
    ]);

    const res = await request(ctx.http())
      .post('/v1/brand/influencers/search')
      .set(headers(seed.ownerToken, seed.brandId))
      .send({ pageSize: 100 });
    expect(res.status, String(res.text).slice(0, 300)).toBe(201);
    const card = (res.body.items as { id: string; views: number | null }[]).find((item) => item.id === influencerId);
    expect(card).toBeDefined();
    expect(card!.views).toBe(12_345);
  });
});

describe('the brand dashboard’s engagement window', () => {
  it('ends on the operating day, so a reading one day past it is outside the average', async () => {
    pinToCairoMidnight();
    const owner = await request(ctx.http()).post('/v1/auth/signup').send({
      email: `window-${Math.random().toString(36).slice(2, 8)}@example.com`,
      password: 'password123',
      fullName: 'Test Owner',
      organizationName: 'Org',
      brandName: 'Brand',
      countryCode: 'EG',
    });
    expect(owner.status, String(owner.text).slice(0, 300)).toBe(201);
    const { influencerId, accountId } = await personWithChannel();
    const [campaign] = await ctx.db
      .insert(schema.campaigns)
      .values({ brandId: owner.body.brandId, name: 'حملة نافذة', status: 'ACTIVE', currency: 'EGP', budget: 1_000 })
      .returning({ id: schema.campaigns.id });
    await ctx.db.insert(schema.invitations).values({ campaignId: campaign.id, influencerId, status: 'PENDING' });

    // Operating day 2026-12-20; fifteen days back is 2026-12-05. Only the first row is inside the window, so the
    // average is its ratio alone: (10 + 10) / 100. The second row, on the 4th, would drag it to ~20 if the window
    // came from the UTC day.
    await ctx.db.insert(schema.metricSnapshots).values([
      { accountId, day: '2026-12-05', followers: 100, avgLikes: 10, avgComments: 10 },
      { accountId, day: '2026-12-04', followers: 100, avgLikes: 999, avgComments: 999 },
    ]);

    const stats = await request(ctx.http())
      .get('/v1/brand/stats')
      .set({ Authorization: `Bearer ${owner.body.accessToken}`, 'X-Brand-Id': owner.body.brandId });
    expect(stats.status, String(stats.text).slice(0, 300)).toBe(200);
    expect(stats.body.participatingInfluencers).toBe(1);
    expect(stats.body.avgEngagementRate).toBeCloseTo(0.2, 6);
  });
});
