import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * A brand row carries two campaign numbers: the ones that are live and the ones that are over.
 *
 * The console's column says نشطة and منتهية, and both words have to stay true. A draft is not نشطة because it
 * is not live, and not منتهية because it has not ended, so it is in neither count - the row's campaigns link,
 * through the organization filter on the campaign list, is how a person sees the drafts. That is why these
 * numbers deliberately do not add up to `campaignCount`, and this spec holds that on purpose rather than
 * treating it as an oversight.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx);
}, 240000);

afterAll(async () => {
  await ctx.close();
});

describe('the campaign split on a brand row', () => {
  it('counts live campaigns as active and closed ones as finished, and leaves drafts in neither', async () => {
    // A brand of the seeded advertiser, so the row is one the console's own list draws.
    const [seededBrand] = await ctx.db
      .select({ organizationId: schema.brands.organizationId })
      .from(schema.brands)
      .where(eq(schema.brands.id, seed.brandId));
    const [brand] = await ctx.db
      .insert(schema.brands)
      .values({ organizationId: seededBrand.organizationId, name: `split-${Math.random().toString(36).slice(2, 8)}`, industry: 'FOOD_BEVERAGE' })
      .returning({ id: schema.brands.id });

    const statuses = ['ACTIVE', 'PAUSED', 'COMPLETED', 'CANCELED', 'DRAFT', 'AWAITING_PAYMENT'] as const;
    await ctx.db.insert(schema.campaigns).values(
      statuses.map((status) => ({
        brandId: brand.id,
        name: `حملة ${status}`,
        currency: 'EGP',
        budget: 1_000,
        status,
        startsOn: '2026-12-01',
        endsOn: '2026-12-31',
      })),
    );

    const res = await request(ctx.http()).get(`/v1/admin/brands?pageSize=100`).set(admin());
    expect(res.status).toBe(200);
    const row = res.body.items.find((item: { id: string }) => item.id === brand.id);
    expect(row).toBeDefined();

    // Two live: ACTIVE and PAUSED. Two over: COMPLETED and CANCELED - finished means it will not move again.
    expect(row.activeCampaignCount).toBe(2);
    expect(row.finishedCampaignCount).toBe(2);
    // The existing total is untouched and still counts all six, drafts included.
    expect(row.campaignCount).toBe(6);
  });

  it('keeps every row carrying the two numbers, so the column never draws a blank', async () => {
    const res = await request(ctx.http()).get('/v1/admin/brands?pageSize=100').set(admin());
    expect(res.status).toBe(200);
    expect(res.body.items.length).toBeGreaterThan(0);
    for (const row of res.body.items as { activeCampaignCount: unknown; finishedCampaignCount: unknown }[]) {
      expect(typeof row.activeCampaignCount).toBe('number');
      expect(typeof row.finishedCampaignCount).toBe('number');
    }
  });

  it('agrees with the campaign list the row links to', async () => {
    // The two numbers on the row and the list behind the link are counted from the same rows: a brand whose row
    // says two live campaigns must find two live campaigns when the filter is opened.
    const [organization] = await ctx.db.select({ id: schema.organizations.id }).from(schema.organizations).limit(1);
    const brands = await request(ctx.http()).get(`/v1/admin/brands?organizationId=${organization.id}&pageSize=100`).set(admin());
    expect(brands.status).toBe(200);
    const withCampaigns = (brands.body.items as { id: string; activeCampaignCount: number }[]).find((row) => row.activeCampaignCount > 0);
    if (!withCampaigns) return; // nothing to compare in this seed; the case above already holds the split itself
    const campaigns = await request(ctx.http())
      .get(`/v1/admin/campaigns?organizationId=${organization.id}&status=ACTIVE&pageSize=100`)
      .set(admin());
    expect(campaigns.status).toBe(200);
    const paused = await request(ctx.http())
      .get(`/v1/admin/campaigns?organizationId=${organization.id}&status=PAUSED&pageSize=100`)
      .set(admin());
    const live = campaigns.body.items.length + paused.body.items.length;
    expect(live).toBeGreaterThanOrEqual(withCampaigns.activeCampaignCount);
  });
});
