import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * The money box the wizard draws before a campaign exists.
 *
 * Three things are pinned here and they are the three ways this can be wrong. It has to be a read: a preview that
 * creates a campaign row, reserves a balance or writes an invitation has already spent something to answer a
 * question. It has to price each person through the code the invitations themselves run - not through prices the
 * client sends, because the portal holds her profile rate and nothing per post type, so a client-priced quote
 * would differ from the offers the campaign then sends. And the rates have to be the ones in force at the call,
 * with VAT-as-a-state rather than a zero.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

const brand = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 8);
  // Egypt prices at 10% fee, 14% VAT and a 150 gift fee - the live configuration. The seed leaves the rates unset,
  // which is the case the last test covers.
  await ctx.db
    .update(schema.countries)
    .set({ feeRateBp: 1000, taxRateBp: 1400, vatEnabled: true, giftFeeAmount: 150 })
    .where(eq(schema.countries.code, 'EG'));
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

const branchIdsOf = async (brandId: string, limit = 2) =>
  (
    await ctx.db
      .select({ id: schema.branches.id })
      .from(schema.branches)
      .where(eq(schema.branches.brandId, brandId))
      .limit(limit)
  ).map((row) => row.id);

const influencersOf = async (count: number) =>
  (await ctx.db.select({ id: schema.influencers.id }).from(schema.influencers).limit(count)).map((row) => row.id);

const quote = (body: unknown) => request(ctx.http()).post('/v1/brand/campaigns/quote').set(brand()).send(body as never);

describe('the campaign quote', () => {
  it('reproduces the total the audit walked on a live campaign: 2,500 offers, 250 fee, 385 VAT, 3,135', async () => {
    // «مراجعة الدفع - مؤثر واحد (سلمى)»: one accepted influencer at the campaign's own amount, 10% fee, 14% VAT on
    // offers plus fee. If this case ever fails, the preview and the charge have diverged.
    const branchIds = await branchIdsOf(seed.brandId, 1);
    const influencers = await influencersOf(1);
    const res = await quote({
      branchIds,
      compensation: 'CASH',
      paymentModel: 'PER_INFLUENCER',
      amountPerInfluencer: 2500,
      campaignTypes: ['POST_PUBLISH'],
      influencerIds: influencers,
    });
    expect(res.status, String(res.text).slice(0, 400)).toBe(200);
    expect(res.body).toMatchObject({
      countryCode: 'EG',
      currency: 'EGP',
      participants: 1,
      dues: 2500,
      feeRateBp: 1000,
      feeRateSource: 'country',
      vatRateBp: 1400,
      vatApplicable: true,
      fee: 250,
      vat: 385,
      total: 3135,
      priceable: true,
      reason: null,
      refused: [],
    });
  });

  it('prices a PER_INFLUENCER offer at her posted rate for the post type, not at the campaign amount', async () => {
    const branchIds = await branchIdsOf(seed.brandId, 1);
    const [posted, fallback] = await influencersOf(2);
    await ctx.db.insert(schema.influencerRates).values({ influencerId: posted, type: 'POST_PUBLISH', currency: 'EGP', amountNet: 4000 });
    const res = await quote({
      branchIds,
      compensation: 'CASH',
      paymentModel: 'PER_INFLUENCER',
      amountPerInfluencer: 1000,
      campaignTypes: ['POST_PUBLISH'],
      influencerIds: [posted, fallback],
    });
    expect(res.status).toBe(200);
    // Her posted 4,000 plus the campaign's own 1,000 for the one with no rate for this type.
    expect(res.body.dues).toBe(5000);
    expect(res.body.participants).toBe(2);
  });

  it('prices a CAMPAIGN_TOTAL offer at her profile rate and names the ones it cannot price', async () => {
    const branchIds = await branchIdsOf(seed.brandId, 1);
    const [pricedOne, noRate] = await influencersOf(2);
    await ctx.db.update(schema.influencers).set({ ratePerCampaignNet: 7000, rateCurrency: 'EGP' }).where(eq(schema.influencers.id, pricedOne));
    await ctx.db.update(schema.influencers).set({ ratePerCampaignNet: null, rateCurrency: null }).where(eq(schema.influencers.id, noRate));
    const res = await quote({
      branchIds,
      compensation: 'CASH',
      paymentModel: 'CAMPAIGN_TOTAL',
      campaignTypes: ['POST_PUBLISH'],
      influencerIds: [pricedOne, noRate],
    });
    expect(res.status).toBe(200);
    expect(res.body.dues).toBe(7000);
    expect(res.body.participants).toBe(1);
    const [her] = await ctx.db.select({ displayName: schema.influencers.displayName }).from(schema.influencers).where(eq(schema.influencers.id, noRate));
    expect(res.body.refused).toEqual([{ influencerId: noRate, displayName: her!.displayName, reason: 'NO_RATE' }]);
  });

  it('writes nothing: no campaign, no invitation, no payment', async () => {
    const branchIds = await branchIdsOf(seed.brandId, 1);
    const influencers = await influencersOf(1);
    const count = async () => ({
      campaigns: (await ctx.db.select({ id: schema.campaigns.id }).from(schema.campaigns)).length,
      invitations: (await ctx.db.select({ id: schema.invitations.id }).from(schema.invitations)).length,
      payments: (await ctx.db.select({ id: schema.campaignPayments.id }).from(schema.campaignPayments)).length,
    });
    const before = await count();
    const res = await quote({ branchIds, compensation: 'CASH', paymentModel: 'PER_INFLUENCER', amountPerInfluencer: 2500, influencerIds: influencers });
    expect(res.status).toBe(200);
    expect(await count()).toEqual(before);
  });

  it('charges the fixed gift fee per participant, and no dues', async () => {
    const branchIds = await branchIdsOf(seed.brandId, 1);
    const influencers = await influencersOf(3);
    const res = await quote({ branchIds, compensation: 'GIFT', paymentModel: 'PER_INFLUENCER', influencerIds: influencers });
    expect(res.status).toBe(200);
    // 3 participants at 150 = 450 fee; 14% VAT on 450 = 63; total 513. A gift campaign owes no dues.
    expect(res.body).toMatchObject({ dues: 0, participants: 3, fee: 450, vat: 63, total: 513, giftFeeAmount: 150 });
  });

  it('refuses a branch that is not this brand\'s', async () => {
    const theirs = await branchIdsOf(seed.mixedCurrencyBrandId, 1);
    const res = await quote({ branchIds: theirs, compensation: 'CASH', paymentModel: 'PER_INFLUENCER', amountPerInfluencer: 1000, influencerIds: [] });
    expect(res.status).toBe(400);
    expect(res.body.code ?? res.body.response?.code).toBe('BRANCH_NOT_YOURS');
  });

  it('reports VAT as a state, not a zero, and says it cannot price when no fee rate is set anywhere', async () => {
    await ctx.db.update(schema.countries).set({ feeRateBp: null, taxRateBp: null, vatEnabled: false }).where(eq(schema.countries.code, 'EG'));
    const billing = await ctx.db
      .select({ value: schema.platformSettings.value })
      .from(schema.platformSettings)
      .where(eq(schema.platformSettings.key, 'billing'));
    const original = billing[0]?.value as Record<string, unknown> | undefined;
    await ctx.db
      .update(schema.platformSettings)
      .set({ value: { ...(original ?? {}), feeRateBp: null } as never })
      .where(eq(schema.platformSettings.key, 'billing'));

    const branchIds = await branchIdsOf(seed.brandId, 1);
    const influencers = await influencersOf(1);
    const res = await quote({ branchIds, compensation: 'CASH', paymentModel: 'PER_INFLUENCER', amountPerInfluencer: 5000, influencerIds: influencers });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ vatApplicable: false, vat: null, fee: null, total: null, priceable: false, reason: 'FEE_RATE_NOT_SET' });
    expect(res.body.feeRateSource).toBe('unset');

    await ctx.db.update(schema.platformSettings).set({ value: (original ?? {}) as never }).where(eq(schema.platformSettings.key, 'billing'));
    await ctx.db
      .update(schema.countries)
      .set({ feeRateBp: 1000, taxRateBp: 1400, vatEnabled: true, giftFeeAmount: 150 })
      .where(eq(schema.countries.code, 'EG'));
  });

  it('refuses a selection with no branch at all', async () => {
    const res = await quote({ branchIds: [], compensation: 'CASH', paymentModel: 'PER_INFLUENCER', influencerIds: [] });
    expect(res.status).toBe(400);
  });
});
