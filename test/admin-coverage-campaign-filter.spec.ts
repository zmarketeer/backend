import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '../src/db/db.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * #586: the admin coverage queue narrows by campaign.
 *
 * The defect this pins is a schema field that looked like a behaviour: the console sent `campaignId`, the
 * query schema did not name it, and an unnamed key is dropped - so every campaign page read the platform's
 * whole queue and three campaigns showed the same count. A test that only checked "the parameter is accepted"
 * would have passed all along, so this one asserts the answer changing: two campaigns, different numbers of
 * pending coverages, and each read answering its own.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let branchId: string;
let influencerIds: string[];
let next = 0;

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });
const influencer = () => influencerIds[next++ % influencerIds.length];

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 12);
  const [branch] = await ctx.db.select().from(schema.branches).where(eq(schema.branches.id, seed.branchIds[0]));
  branchId = branch.id;
  influencerIds = (
    await ctx.db.select({ id: schema.influencers.id }).from(schema.influencers)
  ).map((row) => row.id);
  expect(influencerIds.length).toBeGreaterThan(3);
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

async function campaignWithCoverages(name: string, coverages: number) {
  const [campaign] = await ctx.db
    .insert(schema.campaigns)
    .values({
      brandId: seed.brandId,
      name,
      status: 'ACTIVE',
      currency: 'EGP',
      budget: 10_000,
      paymentModel: 'PER_INFLUENCER',
      amountPerInfluencer: 500,
    })
    .returning();
  await ctx.db.insert(schema.campaignBranches).values({ campaignId: campaign.id, branchId });
  for (let i = 0; i < coverages; i += 1) {
    const [invitation] = await ctx.db
      .insert(schema.invitations)
      .values({
        campaignId: campaign.id,
        influencerId: influencer(),
        status: 'COMPLETED',
        offerNet: 500,
      })
      .returning();
    await ctx.db.insert(schema.coverages).values({
      invitationId: invitation.id,
      platform: 'INSTAGRAM',
      format: 'REEL',
      deliverableKey: `reel-${i}`,
      url: `https://example.com/${name}/${i}`,
      status: 'PENDING',
    });
  }
  return campaign;
}

const queue = (query: string) => request(ctx.http()).get(`/v1/admin/coverages${query}`).set(admin());

describe('the admin coverage queue and a campaign', () => {
  it('answers each campaign its own count, not the platform total', async () => {
    const two = await campaignWithCoverages('حملة بتغطيتين', 2);
    const five = await campaignWithCoverages('حملة بخمس تغطيات', 5);

    const twoRead = await queue(`?campaignId=${two.id}`);
    const fiveRead = await queue(`?campaignId=${five.id}`);
    expect(twoRead.status, JSON.stringify(twoRead.body)).toBe(200);
    expect(fiveRead.status, JSON.stringify(fiveRead.body)).toBe(200);

    expect(twoRead.body.total).toBe(2);
    expect(fiveRead.body.total).toBe(5);
    // The tell that gave the defect away: every campaign answering the same number.
    expect(twoRead.body.total).not.toBe(fiveRead.body.total);
    expect(twoRead.body.items.every((row: { campaignName: string }) => row.campaignName === 'حملة بتغطيتين')).toBe(true);
    expect(fiveRead.body.items.every((row: { campaignName: string }) => row.campaignName === 'حملة بخمس تغطيات')).toBe(true);

    // And without the filter the queue still answers the whole platform, which is what the other screens read.
    const all = await queue('');
    expect(all.status).toBe(200);
    expect(all.body.total).toBeGreaterThanOrEqual(7);
  }, 120_000);

  it('refuses a campaign id that is not a uuid rather than quietly ignoring it', async () => {
    const res = await queue('?campaignId=not-a-uuid');
    expect(res.status).toBe(400);
  }, 60_000);
});
