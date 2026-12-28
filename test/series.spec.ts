import request from 'supertest';
import { createTestApp, headers, seededContext, type TestCtx, dayFrom } from './helpers.js';
import { schema } from '../src/db/db.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 6);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('channel rows', () => {
  it('returns one row per account with its averages over the window', async () => {
    const res = await request(ctx.http()).get(`/v1/brand/influencers/${seed.influencerProfileId}/channels`).set(brand());
    expect(res.status).toBe(200);
    expect(res.body.length).toBeGreaterThan(0);
    const row = res.body[0];
    expect(row).toMatchObject({ windowDays: 30, samples: expect.any(Number), followers: expect.any(Number) });
    expect(row).toHaveProperty('platform');
    expect(row).toHaveProperty('handle');
    // Averages come from the snapshots, so a seeded influencer has real numbers, not nulls.
    expect(row.samples).toBeGreaterThan(0);
    expect(row.avgViews).toBeGreaterThan(0);
  });

  it('honours a shorter window and reports zero samples rather than nulls for it', async () => {
    const res = await request(ctx.http()).get(`/v1/brand/influencers/${seed.influencerProfileId}/channels?days=1`).set(brand());
    expect(res.status).toBe(200);
    expect(res.body.length).toBeGreaterThan(0);
    expect(res.body.every((row: any) => row.windowDays === 1)).toBe(true);
    expect(res.body.every((row: any) => typeof row.samples === 'number')).toBe(true);
  });

  it('refuses an unknown influencer and a window outside the range', async () => {
    expect((await request(ctx.http()).get('/v1/brand/influencers/00000000-0000-4000-8000-000000000000/channels').set(brand())).status).toBe(404);
    expect((await request(ctx.http()).get(`/v1/brand/influencers/${seed.influencerProfileId}/channels?days=0`).set(brand())).status).toBe(400);
  });
});

describe('campaign series', () => {
  async function campaignWithMetrics() {
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'Series campaign', startsOn: dayFrom(-9), endsOn: dayFrom(21), budget: 30000, landingUrl: 'https://example.com/s' });
    const id = created.body.id as string;
    await ctx.db.insert(schema.campaignDailyMetrics).values([
      { campaignId: id, day: '2026-12-02', reach: 100, clicks: 10, couponRedemptions: 1, visits: 5 },
      { campaignId: id, day: '2026-12-03', reach: 150, clicks: 15, couponRedemptions: 2, visits: 7 },
    ]);
    return id;
  }

  it('returns the days it has and totals over them', async () => {
    const id = await campaignWithMetrics();
    const res = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/series?days=365`).set(brand());
    expect(res.status).toBe(200);
    expect(res.body.days).toHaveLength(2);
    expect(res.body.days[0]).toMatchObject({ reach: 100, clicks: 10, couponRedemptions: 1, visits: 5 });
    expect(res.body.totals).toMatchObject({ reach: 250, clicks: 25, couponRedemptions: 3, visits: 12 });
    // These two days carry no impressions or likes reading, so neither total is a zero.
    expect(res.body.totals.impressions).toBeNull();
    expect(res.body.totals.likes).toBeNull();
    expect(res.body.currency).toBe('EGP');
  });

  it('reports impressions and likes only for the days that carry a reading, and sums over those', async () => {
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'Impressions campaign', startsOn: dayFrom(-9), endsOn: dayFrom(21), budget: 20000, landingUrl: 'https://example.com/i' });
    const id = created.body.id as string;
    await ctx.db.insert(schema.campaignDailyMetrics).values([
      { campaignId: id, day: '2026-12-02', reach: 100, impressions: 4000, likes: 320 },
      { campaignId: id, day: '2026-12-03', reach: 150 },
      { campaignId: id, day: '2026-12-04', reach: 90, impressions: 1800, likes: 140 },
    ]);
    const res = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/series?days=365`).set(brand());
    expect(res.status).toBe(200);
    const byDay = Object.fromEntries(res.body.days.map((day: any) => [day.day, day]));
    expect(byDay['2026-12-02']).toMatchObject({ impressions: 4000, likes: 320 });
    // The day in between was never reported: null, not zero, so the chart leaves a gap.
    expect(byDay['2026-12-03'].impressions).toBeNull();
    expect(byDay['2026-12-03'].likes).toBeNull();
    expect(byDay['2026-12-04']).toMatchObject({ impressions: 1800, likes: 140 });
    expect(res.body.totals.impressions).toBe(5800);
    expect(res.body.totals.likes).toBe(460);
    // The counters that are always reported keep summing every day.
    expect(res.body.totals.reach).toBe(340);
  });

  it('reports no impressions or likes total at all when no day carries one, rather than zero', async () => {
    const id = await campaignWithMetrics();
    const res = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/series?days=365`).set(brand());
    expect(res.body.days.every((day: any) => day.impressions === null && day.likes === null)).toBe(true);
    expect(res.body.totals).not.toBeNull();
    expect(res.body.totals.impressions).toBeNull();
    expect(res.body.totals.likes).toBeNull();
  });

  it('reports no totals at all when there are no readings, rather than zeros', async () => {
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'No metrics', startsOn: dayFrom(-9), endsOn: dayFrom(21), budget: 10000, landingUrl: 'https://example.com/n' });
    const res = await request(ctx.http()).get(`/v1/brand/campaigns/${created.body.id}/series`).set(brand());
    expect(res.body.days).toEqual([]);
    expect(res.body.totals).toBeNull();
  });

  it("keeps another brand's campaign out of reach", async () => {
    const id = await campaignWithMetrics();
    const res = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/series`).set(headers(seed.glowOwnerToken, seed.mixedCurrencyBrandId));
    expect(res.status).toBe(404);
  });
});
