import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq, sql } from 'drizzle-orm';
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

  it('keeps one row per person when her coverages are on two platforms', async () => {
    // The card is a list of people, not a list of influencer-platform pairs. Two approved coverages for
    // the same person have to add up inside her row: her coverage count summed, her platforms collected
    // into the one list, her clicks summed, and the campaign total still counting her once.
    const [invitation] = await ctx.db
      .select()
      .from(schema.invitations)
      .where(eq(schema.invitations.campaignId, campaignId))
      .limit(1);
    await ctx.db.insert(schema.coverages).values([
      { invitationId: invitation!.id, platform: 'TIKTOK', format: 'POST', deliverableKey: 'leaderboard-tiktok', status: 'APPROVED' },
      { invitationId: invitation!.id, platform: 'SNAPCHAT', format: 'POST', deliverableKey: 'leaderboard-snapchat', status: 'APPROVED' },
    ]);
    await ctx.db.update(schema.invitations).set({ clicks: 4 }).where(eq(schema.invitations.id, invitation!.id));

    const res = await request(ctx.http()).get(`/v1/admin/campaigns/${campaignId}`).set(admin());
    expect(res.status).toBe(200);
    const block = res.body.topInfluencers as {
      items: { influencerId: string; approvedCoverages: number; platforms: string[]; clicks: number }[];
      total: number;
    };
    const mine = block.items.filter((row) => row.influencerId === invitation!.influencerId);
    expect(mine, 'the same person is listed once, or she is not on the board at all').toHaveLength(1);

    const [approved] = await ctx.db
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.coverages)
      .innerJoin(schema.invitations, eq(schema.coverages.invitationId, schema.invitations.id))
      .where(
        sql`${schema.invitations.influencerId} = ${invitation!.influencerId} and ${schema.invitations.campaignId} = ${campaignId} and ${schema.coverages.status} = 'APPROVED'`,
      );
    expect(mine[0]!.approvedCoverages).toBe(approved!.count);
    expect(mine[0]!.approvedCoverages).toBeGreaterThanOrEqual(2);
    expect(mine[0]!.platforms).toEqual(expect.arrayContaining(['TIKTOK', 'SNAPCHAT']));
    expect(mine[0]!.clicks).toBe(4);

    const [people] = await ctx.db
      .select({ count: sql<number>`count(distinct ${schema.invitations.influencerId})::int` })
      .from(schema.invitations)
      .where(eq(schema.invitations.campaignId, campaignId));
    expect(block.total, 'the total beside the card is the number of people, not the number of rows of work').toBe(people!.count);
  });
});
