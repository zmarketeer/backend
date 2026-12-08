import { eq, sql } from 'drizzle-orm';
import { createTestApp, seedDemo, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { asHHMM, zonedVisitSlot } from '../src/common/local-day.js';

let ctx: TestCtx;
beforeAll(async () => {
  ctx = await createTestApp();
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('demo seed', () => {
  it('produces demo-ready data with 200+ varied influencers', async () => {
    const result = await seedDemo(ctx.db);

    const [influencerCount] = await ctx.db.select({ count: sql<number>`count(*)::int` }).from(schema.influencers);
    expect(influencerCount.count).toBeGreaterThanOrEqual(200);
    expect(result.influencers).toBe(influencerCount.count);

    const countries = await ctx.db.select().from(schema.countries);
    expect(countries.map((c) => c.code).sort()).toEqual(['EG', 'SA']);
    expect(countries.every((c) => c.campaignsEnabled)).toBe(true);
    expect([...new Set(countries.map((c) => c.currency))].sort()).toEqual(['EGP', 'SAR']);

    const [brandCount] = await ctx.db.select({ count: sql<number>`count(*)::int` }).from(schema.brands);
    expect(brandCount.count).toBeGreaterThanOrEqual(3);
    const [campaignCount] = await ctx.db.select({ count: sql<number>`count(*)::int` }).from(schema.campaigns);
    expect(campaignCount.count).toBeGreaterThanOrEqual(6);
    const [inviteCount] = await ctx.db.select({ count: sql<number>`count(*)::int` }).from(schema.invitations);
    expect(inviteCount.count).toBeGreaterThan(30);
    const [coverageCount] = await ctx.db.select({ count: sql<number>`count(*)::int` }).from(schema.coverages);
    expect(coverageCount.count).toBeGreaterThan(0);
    const [metricCount] = await ctx.db.select({ count: sql<number>`count(*)::int` }).from(schema.campaignDailyMetrics);
    expect(metricCount.count).toBeGreaterThan(50);

    const settings = await ctx.db.select().from(schema.platformSettings);
    expect(settings.map((s) => s.key).sort()).toEqual(['billing', 'discovery', 'features', 'followerBands', 'industries', 'matrix', 'taxonomies', 'tiers']);
    expect(settings.find((s) => s.key === 'features')?.value).toMatchObject({ chat: false, supportTicketSystem: false });

    // Variety: both countries, both genders, several categories, mixed verification and licensing.
    const variety = await ctx.db
      .select({
        countries: sql<number>`count(distinct country_code)::int`,
        genders: sql<number>`count(distinct gender)::int`,
        licenses: sql<number>`count(distinct license_status)::int`,
        verified: sql<number>`count(*) filter (where is_verified)::int`,
      })
      .from(schema.influencers);
    expect(variety[0].countries).toBe(2);
    expect(variety[0].genders).toBe(2);
    expect(variety[0].licenses).toBeGreaterThanOrEqual(2);
    expect(variety[0].verified).toBeGreaterThan(0);

    // 15 days of history per account, so the profile chart and forecast have real data.
    const [account] = await ctx.db.select().from(schema.influencerAccounts).limit(1);
    const history = await ctx.db
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.metricSnapshots)
      .where(eq(schema.metricSnapshots.accountId, account.id));
    expect(history[0].count).toBe(15);
  }, 120000);

  it('is repeatable without duplicating data', async () => {
    const before = await ctx.db.select({ count: sql<number>`count(*)::int` }).from(schema.influencers);
    await seedDemo(ctx.db);
    const after = await ctx.db.select({ count: sql<number>`count(*)::int` }).from(schema.influencers);
    expect(after[0].count).toBe(before[0].count);
  }, 120000);
});

describe('seeded visits', () => {
  it('sits inside a window its branch publishes, and no window ships over capacity', async () => {
    await seedDemo(ctx.db, { reset: true, influencerCount: 12 });
    const branches = await ctx.db.select().from(schema.branches);
    const country = new Map(branches.map((row) => [row.id, row.countryCode]));
    const windows = await ctx.db.select().from(schema.visitWindows);
    const invitations = await ctx.db.select().from(schema.invitations);
    const booked = invitations.filter(
      (row) => row.visitAt && ['VISIT_BOOKED', 'CHECKED_IN', 'CONTENT_SUBMITTED', 'PUBLISHED', 'COMPLETED'].includes(row.status),
    );
    expect(booked.length).toBeGreaterThan(0);

    const occupancy = new Map<string, number>();
    for (const invitation of booked) {
      const slot = zonedVisitSlot(country.get(invitation.branchId as string), new Date(invitation.visitAt as Date));
      const match = windows.find(
        (w) => w.branchId === invitation.branchId && w.dayOfWeek === slot.dayOfWeek && asHHMM(w.startsAt) <= slot.hhmm && slot.hhmm < asHHMM(w.endsAt),
      );
      expect(match, `visit ${invitation.id} at ${slot.dateKey} ${slot.hhmm} falls outside every window its branch publishes`).toBeDefined();
      occupancy.set(match!.id, (occupancy.get(match!.id) ?? 0) + 1);
    }
    for (const window of windows) {
      expect(occupancy.get(window.id) ?? 0, `window ${window.id} ships holding more visits than its capacity`).toBeLessThanOrEqual(
        window.maxVisitors,
      );
    }
    // The demo has to show both states the picker handles: a window with a place free and a window
    // that is exactly full. A seed change that quietly removes either one removes a designed state.
    expect(windows.some((window) => (occupancy.get(window.id) ?? 0) < window.maxVisitors)).toBe(true);
    expect(windows.some((window) => (occupancy.get(window.id) ?? 0) === window.maxVisitors)).toBe(true);
  }, 120000);
});
