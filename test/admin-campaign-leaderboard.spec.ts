import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * One ranking, two routes.
 *
 * The console has no way to see the campaign leaderboard, and the admin lane was right not to build a
 * second one from the invitations endpoint. The admin campaign detail returns the block the brand report
 * returns, from the same method - so the two cannot answer the same question differently.
 */
let ctx: TestCtx;
let adminToken: string;
let ownerToken: string;
let brandId: string;
let campaignId: string;

const admin = () => ({ Authorization: `Bearer ${adminToken}` });
const brand = () => ({ Authorization: `Bearer ${ownerToken}`, 'X-Brand-Id': brandId });

beforeAll(async () => {
  ctx = await createTestApp();
  const s = await seededContext(ctx);
  adminToken = s.adminToken;
  ownerToken = s.ownerToken;
  brandId = s.brandId;
  const [campaign] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.brandId, brandId));
  campaignId = campaign!.id;
}, 60000);

afterAll(async () => {
  await ctx.close();
});

describe('GET /v1/admin/campaigns/:id', () => {
  it('carries the same top influencers block the brand report returns', async () => {
    const fromAdmin = await request(ctx.http()).get(`/v1/admin/campaigns/${campaignId}`).set(admin());
    expect(fromAdmin.status).toBe(200);
    expect(fromAdmin.body.topInfluencers).toMatchObject({
      items: expect.any(Array),
      total: expect.any(Number),
      limit: expect.any(Number),
    });

    const fromBrand = await request(ctx.http()).get(`/v1/brand/campaigns/${campaignId}/report`).set(brand());
    expect(fromBrand.status).toBe(200);
    // The whole block, not just its shape: one method means one answer.
    expect(fromAdmin.body.topInfluencers).toEqual(fromBrand.body.topInfluencers);
  });

  it('ranks by approved coverage and names the campaign total beside the top rows', async () => {
    const res = await request(ctx.http()).get(`/v1/admin/campaigns/${campaignId}`).set(admin());
    const block = res.body.topInfluencers as { items: { approvedCoverages: number }[]; total: number; limit: number };
    const counts = block.items.map((row) => row.approvedCoverages);
    expect([...counts].sort((a, b) => b - a)).toEqual(counts);
    expect(block.total).toBeGreaterThanOrEqual(block.items.length);
  });

  it('refuses a caller with no platform role', async () => {
    const res = await request(ctx.http()).get(`/v1/admin/campaigns/${campaignId}`).set(brand());
    expect([401, 403]).toContain(res.status);
  });
});
