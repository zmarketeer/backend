import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, headers, seededContext, type TestCtx, dayFrom } from './helpers.js';

/**
 * Two fields the campaign screens read and the API did not carry: what the campaign asks for as a
 * set, so a chip can be drawn and the list filtered by it, and the reach of the period before the one
 * the report is showing, so the KPI can print a change instead of a bare number.
 */

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const h = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 6);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

async function campaignWithTypes(name: string, types: ('BRANCH_VISIT' | 'DELIVERY_REVIEW' | 'POST_SHARE' | 'POST_PUBLISH')[]) {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(h())
    .send({ name, startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 50000, landingUrl: 'https://example.com/landing', types });
  expect(created.status).toBe(201);
  return created.body.id as string;
}

describe('campaign fields', () => {
  it('carries the campaign types and filters the list by one', async () => {
    const visit = await campaignWithTypes('حملة زيارة فقط', ['BRANCH_VISIT']);
    const share = await campaignWithTypes('حملة نشر فقط', ['POST_SHARE']);

    const all = await request(ctx.http()).get('/v1/brand/campaigns/search?pageSize=50').set(h());
    expect(all.status).toBe(200);
    const visitRow = all.body.items.find((item: any) => item.id === visit);
    expect(visitRow.types).toEqual(['BRANCH_VISIT']);

    const onlyShare = await request(ctx.http()).get('/v1/brand/campaigns/search?pageSize=50&type=POST_SHARE').set(h());
    expect(onlyShare.status).toBe(200);
    expect(onlyShare.body.items.every((item: any) => item.types.includes('POST_SHARE'))).toBe(true);
    expect(onlyShare.body.items.some((item: any) => item.id === visit)).toBe(false);
    expect(onlyShare.body.items.some((item: any) => item.id === share)).toBe(true);
  });

  it('reports the reach of the previous period, and null when that period has no day', async () => {
    const campaignId = await campaignWithTypes('حملة بمقارنة', ['BRANCH_VISIT']);
    const dayKey = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
    await ctx.db.insert(schema.campaignDailyMetrics).values([
      { campaignId, day: dayKey(1), reach: 100, clicks: 1, couponRedemptions: 0, visits: 0 },
      { campaignId, day: dayKey(35), reach: 40, clicks: 0, couponRedemptions: 0, visits: 0 },
    ]);

    const series = await request(ctx.http()).get(`/v1/brand/campaigns/${campaignId}/series?days=30`).set(h());
    expect(series.status).toBe(200);
    expect(series.body.totals.reach).toBe(100);
    expect(series.body.previousReach).toBe(40);

    const empty = await campaignWithTypes('حملة بلا تاريخ', ['BRANCH_VISIT']);
    const none = await request(ctx.http()).get(`/v1/brand/campaigns/${empty}/series?days=30`).set(h());
    expect(none.status).toBe(200);
    expect(none.body.previousReach).toBeNull();

    await ctx.db.delete(schema.campaignDailyMetrics).where(eq(schema.campaignDailyMetrics.campaignId, campaignId));
  });

  it('says impressions and likes are not measured instead of leaving a blank or a zero', async () => {
    const campaignId = await campaignWithTypes('حملة بلا قراءة ظهور', ['BRANCH_VISIT']);
    const dayKey = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
    // A day the platform collectors have not read: reach arrives from the branch side, impressions
    // and likes have no source yet.
    await ctx.db.insert(schema.campaignDailyMetrics).values([
      { campaignId, day: dayKey(2), reach: 300, clicks: 2, couponRedemptions: 0, visits: 0 },
    ]);

    const unmeasured = await request(ctx.http()).get(`/v1/brand/campaigns/${campaignId}/series?days=30`).set(h());
    expect(unmeasured.status).toBe(200);
    expect(unmeasured.body.totals.reach).toBe(300);
    expect(unmeasured.body.totals.impressions).toBeNull();
    expect(unmeasured.body.totals.likes).toBeNull();
    expect(unmeasured.body.metricsNote).toContain('جمع بيانات المنصات');
    expect(unmeasured.body.metricsNote).toContain('الظهور');
    expect(unmeasured.body.metricsNote).toContain('الإعجابات');

    // A campaign with no day at all still says why the two figures are absent.
    const noDays = await campaignWithTypes('حملة بلا أي يوم', ['BRANCH_VISIT']);
    const none = await request(ctx.http()).get(`/v1/brand/campaigns/${noDays}/series?days=30`).set(h());
    expect(none.status).toBe(200);
    expect(none.body.totals).toBeNull();
    expect(none.body.metricsNote).toContain('جمع بيانات المنصات');

    // Once a reading exists the note goes away: the number is the whole statement.
    await ctx.db.insert(schema.campaignDailyMetrics).values([
      { campaignId, day: dayKey(3), reach: 0, clicks: 0, couponRedemptions: 0, visits: 0, impressions: 500, likes: 20 },
    ]);
    const measured = await request(ctx.http()).get(`/v1/brand/campaigns/${campaignId}/series?days=30`).set(h());
    expect(measured.body.totals.impressions).toBe(500);
    expect(measured.body.totals.likes).toBe(20);
    expect(measured.body.metricsNote).toBeNull();

    // Only one of the two read: the note names that one and leaves the other alone.
    const halfCampaign = await campaignWithTypes('حملة بقراءة ظهور فقط', ['BRANCH_VISIT']);
    await ctx.db.insert(schema.campaignDailyMetrics).values([
      { campaignId: halfCampaign, day: dayKey(4), reach: 0, clicks: 0, couponRedemptions: 0, visits: 0, impressions: 10 },
    ]);
    const half = await request(ctx.http()).get(`/v1/brand/campaigns/${halfCampaign}/series?days=30`).set(h());
    expect(half.body.totals.impressions).toBe(10);
    expect(half.body.totals.likes).toBeNull();
    expect(half.body.metricsNote).toContain('الإعجابات');
    expect(half.body.metricsNote).not.toContain('الظهور');

    await ctx.db.delete(schema.campaignDailyMetrics).where(eq(schema.campaignDailyMetrics.campaignId, halfCampaign));

    await ctx.db.delete(schema.campaignDailyMetrics).where(eq(schema.campaignDailyMetrics.campaignId, campaignId));
  });
});
