import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createTestApp, dayFrom, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * Every offer says where its number came from.
 *
 * Five different facts produced the same `offerNet`: the brand typed a number, she had posted a rate for this post
 * type, she had priced her profile per campaign, the campaign's own amount stood in for a missing rate, or the
 * campaign pays in kind and there is no number at all. A screen could only guess which by re-reading her rate
 * today - and her rate today is not the basis of an offer made in March.
 *
 * So the row carries the origin beside the amount: `offerSource`. The one case it cannot answer is a row written
 * before the column, and that row reads null - NOT_RECORDED - rather than being back-filled from her current price.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

const brand = () => headers(seed.ownerToken, seed.brandId);
const platform = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 12);
}, 120_000);

afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  // Each test starts with no offer anywhere and no posted rate: the seed's profile rate is a different door.
  await ctx.db.delete(schema.invitations);
  await ctx.db.delete(schema.influencerRates);
  await ctx.db
    .update(schema.influencers)
    .set({ ratePerCampaignNet: null, rateCurrency: null, hasRate: false })
    .where(eq(schema.influencers.id, seed.influencerProfileId));
});

/** A cash campaign that is open for direct invites, with one post type so a posted rate can be matched to it. */
async function collectingCampaign(paymentModel: 'PER_INFLUENCER' | 'CAMPAIGN_TOTAL', amountPerInfluencer?: number) {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], 
      name: `offer-source-${Math.random().toString(36).slice(2, 8)}`,
      startsOn: dayFrom(1),
      endsOn: dayFrom(21),
      branchIds: [seed.branchIds[0]],
      paymentModel,
      ...(paymentModel === 'PER_INFLUENCER' ? { amountPerInfluencer: amountPerInfluencer ?? 7_000 } : { budget: 50_000 }),
    });
  expect(created.status, String(created.text).slice(0, 300)).toBe(201);
  const campaignId = created.body.id as string;
  const activated = await request(ctx.http())
    .post(`/v1/admin/campaigns/${campaignId}/status`)
    .set(platform())
    .send({ status: 'COLLECTING_RESPONSES' });
  expect(activated.status, String(activated.text).slice(0, 300)).toBe(201);
  const types = await ctx.db.select().from(schema.campaignTypes).limit(1);
  const type = types[0]?.type ?? 'POST';
  await ctx.db.insert(schema.campaignTypes).values({ campaignId, type });
  return { campaignId, type, currency: created.body.currency as string };
}

/** A campaign that pays in kind: the gift is the value and there is no number to offer. */
async function giftCampaign() {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], 
      name: `offer-source-gift-${Math.random().toString(36).slice(2, 8)}`,
      startsOn: dayFrom(1),
      endsOn: dayFrom(21),
      branchIds: [seed.branchIds[0]],
      compensation: 'GIFT',
      voucherName: 'هدية',
    });
  expect(created.status, String(created.text).slice(0, 300)).toBe(201);
  const campaignId = created.body.id as string;
  const activated = await request(ctx.http())
    .post(`/v1/admin/campaigns/${campaignId}/status`)
    .set(platform())
    .send({ status: 'COLLECTING_RESPONSES' });
  expect(activated.status, String(activated.text).slice(0, 300)).toBe(201);
  return campaignId;
}

const invite = (campaignId: string, offerNet?: number) =>
  request(ctx.http())
    .post(`/v1/brand/campaigns/${campaignId}/invitations`)
    .set(brand())
    .send({ influencerIds: [seed.influencerProfileId], branchId: seed.branchIds[0], ...(offerNet === undefined ? {} : { offerNet }) });

const rows = (campaignId: string) =>
  ctx.db
    .select({ offerNet: schema.invitations.offerNet, offerSource: schema.invitations.offerSource })
    .from(schema.invitations)
    .where(eq(schema.invitations.campaignId, campaignId));

describe('the offer records where its number came from', () => {
  it('is REQUEST when the brand types the number', async () => {
    const { campaignId } = await collectingCampaign('CAMPAIGN_TOTAL');
    const res = await invite(campaignId, 9_500);
    expect(res.status, String(res.text).slice(0, 300)).toBe(201);
    expect(await rows(campaignId)).toEqual([{ offerNet: 9_500, offerSource: 'REQUEST' }]);
  });

  it('is POSTED_RATE when her rate for this post type is the number', async () => {
    const { campaignId, type, currency } = await collectingCampaign('PER_INFLUENCER');
    await ctx.db.insert(schema.influencerRates).values({ influencerId: seed.influencerProfileId, type, currency, amountNet: 4_200 });
    const res = await invite(campaignId);
    expect(res.status, String(res.text).slice(0, 300)).toBe(201);
    expect(await rows(campaignId)).toEqual([{ offerNet: 4_200, offerSource: 'POSTED_RATE' }]);
  });

  it('is CAMPAIGN_AMOUNT when she has not priced this type and the campaign amount stands in', async () => {
    const { campaignId } = await collectingCampaign('PER_INFLUENCER', 6_100);
    // No rate row at all: the campaign's own amount is the offer, and saying POSTED_RATE here would credit her
    // with a price she never set.
    const res = await invite(campaignId);
    expect(res.status, String(res.text).slice(0, 300)).toBe(201);
    expect(await rows(campaignId)).toEqual([{ offerNet: 6_100, offerSource: 'CAMPAIGN_AMOUNT' }]);
  });

  it('is PROFILE_RATE when her profile price is the number', async () => {
    const { campaignId } = await collectingCampaign('CAMPAIGN_TOTAL');
    await ctx.db
      .update(schema.influencers)
      .set({ ratePerCampaignNet: 33_000, rateCurrency: 'EGP', hasRate: true })
      .where(eq(schema.influencers.id, seed.influencerProfileId));
    const res = await invite(campaignId);
    expect(res.status, String(res.text).slice(0, 300)).toBe(201);
    expect(await rows(campaignId)).toEqual([{ offerNet: 33_000, offerSource: 'PROFILE_RATE' }]);
  });

  it('is NONE on a campaign that pays in kind, where the offer is null and not a price of zero', async () => {
    const campaignId = await giftCampaign();
    const res = await invite(campaignId);
    expect(res.status, String(res.text).slice(0, 300)).toBe(201);
    expect(await rows(campaignId)).toEqual([{ offerNet: null, offerSource: 'NONE' }]);
  });

  it('is POSTED_RATE through the queue door too, not only the direct one', async () => {
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], 
        name: `offer-source-queue-${Math.random().toString(36).slice(2, 8)}`,
        startsOn: dayFrom(1),
        endsOn: dayFrom(21),
        branchIds: [seed.branchIds[0]],
        budget: 50_000,
      });
    expect(created.status, String(created.text).slice(0, 300)).toBe(201);
    const campaignId = created.body.id as string;
    await ctx.db
      .update(schema.influencers)
      .set({ ratePerCampaignNet: 8_800, rateCurrency: 'EGP', hasRate: true })
      .where(eq(schema.influencers.id, seed.influencerProfileId));
    const queued = await request(ctx.http())
      .put(`/v1/brand/campaigns/${campaignId}/invitees`)
      .set(brand())
      .send({ invitees: [{ influencerId: seed.influencerProfileId }] });
    expect(queued.status, String(queued.text).slice(0, 300)).toBe(200);
    const live = await request(ctx.http())
      .post(`/v1/admin/campaigns/${campaignId}/status`)
      .set(platform())
      .send({ status: 'ACTIVE' });
    expect(live.status, String(live.text).slice(0, 300)).toBe(201);
    expect(await rows(campaignId)).toEqual([{ offerNet: 8_800, offerSource: 'POSTED_RATE' }]);
  });
});

describe('the read', () => {
  it('carries the origin on the campaign detail, so a screen states the basis instead of inferring it', async () => {
    const { campaignId } = await collectingCampaign('CAMPAIGN_TOTAL');
    await ctx.db
      .update(schema.influencers)
      .set({ ratePerCampaignNet: 12_000, rateCurrency: 'EGP', hasRate: true })
      .where(eq(schema.influencers.id, seed.influencerProfileId));
    expect((await invite(campaignId)).status).toBe(201);
    const detail = await request(ctx.http()).get(`/v1/brand/campaigns/${campaignId}`).set(brand());
    expect(detail.status).toBe(200);
    const [row] = detail.body.invitations as { offerNet: number; offerSource: string | null }[];
    expect(row).toMatchObject({ offerNet: 12_000, offerSource: 'PROFILE_RATE' });
  });

  it('reports null for a row written before the column, even after she sets a rate', async () => {
    const { campaignId } = await collectingCampaign('CAMPAIGN_TOTAL');
    // Written the way a pre-column row was: no origin, because nobody recorded one.
    await ctx.db.insert(schema.invitations).values({
      campaignId,
      influencerId: seed.influencerProfileId,
      branchId: seed.branchIds[0],
      offerNet: 5_000,
    });
    // She prices herself afterwards. The basis of the old offer does not change with her price today.
    await ctx.db
      .update(schema.influencers)
      .set({ ratePerCampaignNet: 5_000, rateCurrency: 'EGP', hasRate: true })
      .where(eq(schema.influencers.id, seed.influencerProfileId));
    const detail = await request(ctx.http()).get(`/v1/brand/campaigns/${campaignId}`).set(brand());
    expect(detail.status).toBe(200);
    const [row] = detail.body.invitations as { offerNet: number; offerSource: string | null }[];
    expect(row).toMatchObject({ offerNet: 5_000, offerSource: null });
    // And the stored row says the same, so no read invents a basis that the write never recorded.
    const [stored] = await ctx.db
      .select({ offerSource: schema.invitations.offerSource })
      .from(schema.invitations)
      .where(and(eq(schema.invitations.campaignId, campaignId), eq(schema.invitations.influencerId, seed.influencerProfileId)));
    expect(stored!.offerSource).toBeNull();
  });
});
