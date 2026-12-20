import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { CampaignMetricsService } from '../src/modules/campaigns/campaign-metrics.service.js';
import { todayInOperatingZone } from '../src/common/local-day.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * A day of campaign metrics is a calendar day in the operating zone.
 *
 * `bumpMetric` writes a click, a redemption or a visit onto today's row, and it took today from the UTC day.
 * Between midnight and two in the morning in Cairo that is still yesterday's row - the one the seed already
 * wrote - so the day the brand is looking at never moved and the night's activity landed on the wrong day. The
 * clock here is pinned at 23:30Z: half past one in the morning in Cairo, still the 19th in UTC.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let metrics: CampaignMetricsService;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
  metrics = ctx.app.get(CampaignMetricsService);
}, 240000);

afterAll(async () => {
  await ctx.close();
});

afterEach(() => {
  vi.useRealTimers();
});

function pinTheHourWhereTheDaysDisagree() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-19T23:30:00Z'));
  expect(todayInOperatingZone()).toBe('2026-12-20');
  expect(new Date().toISOString().slice(0, 10)).toBe('2026-12-19');
}

/** A campaign of this brand with no metrics rows of its own, so the day this test writes is the only one. */
async function campaignWithoutMetrics() {
  const [campaign] = await ctx.db
    .insert(schema.campaigns)
    .values({
      brandId: seed.brandId,
      name: `metrics-day-${Math.random().toString(36).slice(2, 8)}`,
      currency: 'EGP',
      budget: 50_000,
      status: 'ACTIVE',
      startsOn: '2026-12-01',
      endsOn: '2026-12-31',
    })
    .returning({ id: schema.campaigns.id });
  return campaign.id;
}

const dayOf = async (campaignId: string) =>
  (
    await ctx.db
      .select({ day: schema.campaignDailyMetrics.day })
      .from(schema.campaignDailyMetrics)
      .where(eq(schema.campaignDailyMetrics.campaignId, campaignId))
  ).map((row) => row.day);

describe('the day a metric lands on', () => {
  it('is the operating day, even while the UTC day is still yesterday', async () => {
    pinTheHourWhereTheDaysDisagree();
    const campaignId = await campaignWithoutMetrics();
    await metrics.bumpMetric(campaignId, { clicks: 1 });
    // Half past one in the morning in Cairo is the 20th, and the click belongs to the day the screens read.
    expect(await dayOf(campaignId)).toEqual(['2026-12-20']);
  });

  it('adds to that same day rather than starting a second row', async () => {
    pinTheHourWhereTheDaysDisagree();
    const campaignId = await campaignWithoutMetrics();
    await metrics.bumpMetric(campaignId, { clicks: 1 });
    await metrics.bumpMetric(campaignId, { clicks: 1 });
    const rows = await ctx.db
      .select({ day: schema.campaignDailyMetrics.day, clicks: schema.campaignDailyMetrics.clicks })
      .from(schema.campaignDailyMetrics)
      .where(and(eq(schema.campaignDailyMetrics.campaignId, campaignId)));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ day: '2026-12-20', clicks: 2 });
  });
});
