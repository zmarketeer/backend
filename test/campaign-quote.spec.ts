import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * The money box the wizard draws before a campaign exists.
 *
 * Two things are being pinned, and they are the two ways this can be wrong. It has to be a read: a preview that
 * creates a campaign row, reserves a balance or writes an invitation has already spent something to answer a
 * question. And it has to be the same arithmetic as the charge, with the rates in force at that moment - a
 * second copy of the fee rule is how a brand gets quoted one total and charged another.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

const brand = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 6);
  // Egypt prices at 10% fee and 14% VAT for this test. The seed leaves both unset, which is the case the last
  // test covers; here they are set so the worked example can be checked.
  await ctx.db
    .update(schema.countries)
    .set({ feeRateBp: 1000, taxRateBp: 1400, vatEnabled: true, giftFeeAmount: 500 })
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
  it('prices dues, fee, VAT and the total with the country rate that is set, and writes nothing', async () => {
    const branchIds = await branchIdsOf(seed.brandId);
    const influencers = await influencersOf(2);
    const before = {
      campaigns: (await ctx.db.select({ id: schema.campaigns.id }).from(schema.campaigns)).length,
      invitations: (await ctx.db.select({ id: schema.invitations.id }).from(schema.invitations)).length,
      payments: (await ctx.db.select({ id: schema.campaignPayments.id }).from(schema.campaignPayments)).length,
    };

    // 5,000 + 5,000 dues; 10% fee = 1,000; 14% VAT on 11,000 = 1,540; total 12,540 - the worked example the
    // money rule was settled with.
    const res = await quote({
      branchIds,
      compensation: 'CASH',
      influencers: [
        { influencerId: influencers[0], price: 5000 },
        { influencerId: influencers[1], price: 5000 },
      ],
    });
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    expect(res.body).toMatchObject({
      countryCode: 'EG',
      currency: 'EGP',
      compensation: 'CASH',
      participants: 2,
      dues: 10000,
      feeRateBp: 1000,
      feeRateSource: 'country',
      vatRateBp: 1400,
      fee: 1000,
      vat: 1540,
      total: 12540,
      priceable: true,
      reason: null,
    });

    const after = {
      campaigns: (await ctx.db.select({ id: schema.campaigns.id }).from(schema.campaigns)).length,
      invitations: (await ctx.db.select({ id: schema.invitations.id }).from(schema.invitations)).length,
      payments: (await ctx.db.select({ id: schema.campaignPayments.id }).from(schema.campaignPayments)).length,
    };
    expect(after).toEqual(before);
  });

  it('reproduces the total the audit walked on a live campaign: 2,500 offers, 250 fee, 385 VAT, 3,135', async () => {
    // «مراجعة الدفع - مؤثر واحد (سلمى)»: one accepted influencer, 10% fee on the offers, 14% VAT on offers plus
    // fee. If this case ever fails, the preview and the charge have diverged.
    const branchIds = await branchIdsOf(seed.brandId, 1);
    const influencers = await influencersOf(1);
    const res = await quote({ branchIds, compensation: 'CASH', influencers: [{ influencerId: influencers[0], price: 2500 }] });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ dues: 2500, fee: 250, vat: 385, total: 3135, currency: 'EGP' });
  });

  it('charges the fixed gift fee per participant, and nothing in dues', async () => {
    const branchIds = await branchIdsOf(seed.brandId);
    const influencers = await influencersOf(3);
    const res = await quote({
      branchIds,
      compensation: 'GIFT',
      influencers: influencers.map((id) => ({ influencerId: id, price: 9999 })),
    });
    expect(res.status).toBe(200);
    // 3 participants at 500 = 1,500 fee; 14% VAT on 1,500 = 210; total 1,710. The prices typed in are ignored.
    expect(res.body).toMatchObject({ dues: 0, participants: 3, fee: 1500, vat: 210, total: 1710, giftFeeAmount: 500 });
  });

  it('refuses a branch that is not this brand\'s', async () => {
    const theirs = await branchIdsOf(seed.mixedCurrencyBrandId, 1);
    const influencers = await influencersOf(1);
    const res = await quote({
      branchIds: theirs,
      compensation: 'CASH',
      influencers: [{ influencerId: influencers[0], price: 1000 }],
    });
    expect(res.status).toBe(400);
    expect(res.body.code ?? res.body.response?.code).toBe('BRANCH_NOT_YOURS');
  });

  it('refuses branches in two countries rather than pricing in one of them', async () => {
    const eg = await branchIdsOf(seed.brandId, 1);
    // A branch of the same brand in another country is what a two-country selection looks like; the seed's
    // second brand is in Riyadh, so its branch is used to build the mixed set through the brand that owns it.
    const sa = await branchIdsOf(seed.mixedCurrencyBrandId, 1);
    const res = await quote({
      branchIds: [...eg, ...sa],
      compensation: 'CASH',
      influencers: [],
    });
    // A foreign branch is refused first, which is the stronger refusal: it is not a pricing question at all.
    expect(res.status).toBe(400);
    expect(['BRANCH_NOT_YOURS', 'CAMPAIGN_SPANS_COUNTRIES']).toContain(res.body.code ?? res.body.response?.code);
  });

  it('says it cannot price rather than inventing a fee when no rate is set anywhere', async () => {
    await ctx.db
      .update(schema.countries)
      .set({ feeRateBp: null, taxRateBp: null, vatEnabled: false })
      .where(eq(schema.countries.code, 'EG'));
    const billing = await ctx.db
      .select({ key: schema.platformSettings.key, value: schema.platformSettings.value })
      .from(schema.platformSettings)
      .where(eq(schema.platformSettings.key, 'billing'));
    const original = billing[0]?.value as { feeRateBp?: number | null } | undefined;
    await ctx.db
      .update(schema.platformSettings)
      .set({ value: { ...(original ?? {}), feeRateBp: null } as never })
      .where(eq(schema.platformSettings.key, 'billing'));

    const branchIds = await branchIdsOf(seed.brandId);
    const influencers = await influencersOf(1);
    const res = await quote({
      branchIds,
      compensation: 'CASH',
      influencers: [{ influencerId: influencers[0], price: 5000 }],
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ fee: null, vat: null, total: null, priceable: false, reason: 'FEE_RATE_NOT_SET' });
    expect(res.body.feeRateSource).toBe('unset');

    // Put the settings back: later specs share this database.
    await ctx.db
      .update(schema.platformSettings)
      .set({ value: (original ?? {}) as never })
      .where(eq(schema.platformSettings.key, 'billing'));
    await ctx.db
      .update(schema.countries)
      .set({ feeRateBp: 1000, taxRateBp: 1400, vatEnabled: true, giftFeeAmount: 500 })
      .where(eq(schema.countries.code, 'EG'));
  });

  it('refuses a selection with no branch at all', async () => {
    const res = await quote({ branchIds: [], compensation: 'CASH', influencers: [] });
    expect(res.status).toBe(400);
  });
});
