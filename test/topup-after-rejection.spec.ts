import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { schema } from '../src/db/db.js';
import { CampaignsService } from '../src/modules/campaigns/campaigns.service.js';
import { SettingsService } from '../src/modules/platform/settings.service.js';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';

/**
 * #525: a top-up filed after a rejected receipt, with a late participant added since, must answer.
 *
 * The card reports that exact sequence hanging past 105 seconds while three near-identical ones answer in
 * under three. It also says the first question is whether this is the product or PGlite - every spec here runs
 * on a single connection - so this file exists to reproduce it and to say where it stops, not to assert a fix
 * yet. The assertion is deliberately the cheap one: it answers, with a status, at all.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let campaigns: CampaignsService;
let branchId: string;
let countryCode: string;
let influencerIds: string[];
let next = 0;

const GIFT_FEE = 500;
const brand = () => headers(seed.ownerToken, seed.brandId);
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });
const mark = (step: string) => process.stdout.write(`[525] ${step}\n`);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 12);
  campaigns = ctx.app.get(CampaignsService);
  const [branch] = await ctx.db.select().from(schema.branches).where(eq(schema.branches.id, seed.branchIds[0]));
  branchId = branch.id;
  countryCode = branch.countryCode as string;
  influencerIds = (
    await ctx.db
      .select({ id: schema.influencers.id })
      .from(schema.influencers)
      .where(
        and(
          eq(schema.influencers.isVisible, true),
          eq(schema.influencers.approvalStatus, 'APPROVED'),
          eq(schema.influencers.countryCode, countryCode),
        ),
      )
  ).map((row) => row.id);
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  await ctx.app.get(SettingsService).set('billing', {
    feeRateBp: 1000,
    bank: { bankName: 'بنك', accountName: 'ZMarketeer', iban: 'EG380019000500000000263180002' },
  });
  await ctx.db.update(schema.countries).set({ giftFeeAmount: GIFT_FEE, vatEnabled: true, taxRateBp: 1400 }).where(eq(schema.countries.code, countryCode));
});

const influencer = () => influencerIds[next++ % influencerIds.length];

async function giftCampaign() {
  const [campaign] = await ctx.db
    .insert(schema.campaigns)
    .values({
      brandId: seed.brandId,
      name: `topup after rejection ${Math.random()}`,
      status: 'AWAITING_PAYMENT',
      currency: 'EGP',
      compensation: 'GIFT',
      budget: null,
      amountPerInfluencer: null,
      paymentModel: 'PER_INFLUENCER',
    })
    .returning();
  await ctx.db.insert(schema.campaignBranches).values({ campaignId: campaign.id, branchId });
  for (let i = 0; i < 2; i += 1) {
    await ctx.db.insert(schema.invitations).values({
      campaignId: campaign.id,
      influencerId: influencer(),
      status: 'COMPLETED',
      offerNet: null,
      lateAddition: false,
    });
  }
  return campaign;
}

async function agreedLate(campaignId: string) {
  const influencerId = influencer();
  const res = await request(ctx.http())
    .post(`/v1/brand/campaigns/${campaignId}/invitations`)
    .set(brand())
    .send({ influencerIds: [influencerId], lateAddition: true });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const [row] = await ctx.db
    .select()
    .from(schema.invitations)
    .where(and(eq(schema.invitations.campaignId, campaignId), eq(schema.invitations.influencerId, influencerId)));
  await campaigns.acceptInvitation(row.id, null);
}

describe('a top-up after a rejected receipt with a late participant', () => {
  it('answers at all', async () => {
    const campaign = await giftCampaign();
    mark('campaign created');
    const filed = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaign.id}/payment`)
      .set(brand())
      .send({ receiptKey: 'receipts/initial.png', reference: 'P-1' });
    mark(`initial receipt ${filed.status}`);
    expect(filed.status, JSON.stringify(filed.body)).toBe(201);

    const rejected = await request(ctx.http())
      .post(`/v1/admin/payments/${filed.body.id}/reject`)
      .set(admin())
      .send({ note: 'الإيصال مش واضح' });
    mark(`rejection ${rejected.status}`);
    expect(rejected.status).toBe(201);

    await agreedLate(campaign.id);
    mark('late participant agreed');

    const topup = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaign.id}/topup`)
      .set(brand())
      .send({ receiptKey: 'receipts/topup.png', reference: 'T-1' });
    mark(`topup ${topup.status}`);
    expect(topup.status, JSON.stringify(topup.body)).toBe(201);
  }, 60_000);
});

describe('the variants the card separates', () => {
  const fileCampaignReceipt = (id: string) =>
    request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/initial.png', reference: 'P-1' });
  const fileTopup = (id: string) =>
    request(ctx.http()).post(`/v1/brand/campaigns/${id}/topup`).set(brand()).send({ receiptKey: 'receipts/topup.png', reference: 'T-1' });

  it('answers when the rejected receipt was verified first', async () => {
    const campaign = await giftCampaign();
    const filed = await fileCampaignReceipt(campaign.id);
    expect(filed.status).toBe(201);
    expect((await request(ctx.http()).post(`/v1/admin/payments/${filed.body.id}/verify`).set(admin()).send({})).status).toBe(201);
    expect((await request(ctx.http()).post(`/v1/admin/payments/${filed.body.id}/reject`).set(admin()).send({ note: 'x' })).status).toBe(201);
    await agreedLate(campaign.id);
    const topup = await fileTopup(campaign.id);
    mark(`verified-then-rejected topup ${topup.status}`);
    expect(topup.status, JSON.stringify(topup.body)).toBe(201);
  }, 60_000);

  it('answers when a top-up itself was rejected first', async () => {
    const campaign = await giftCampaign();
    await agreedLate(campaign.id);
    const first = await fileTopup(campaign.id);
    expect(first.status).toBe(201);
    expect((await request(ctx.http()).post(`/v1/admin/payments/${first.body.id}/reject`).set(admin()).send({ note: 'x' })).status).toBe(201);
    await agreedLate(campaign.id);
    const second = await fileTopup(campaign.id);
    mark(`topup after rejected topup ${second.status}`);
    expect(second.status, JSON.stringify(second.body)).toBe(201);
  }, 60_000);

  it('answers on a running campaign with a rejection behind it', async () => {
    const campaign = await giftCampaign();
    await ctx.db.update(schema.campaigns).set({ status: 'ACTIVE' }).where(eq(schema.campaigns.id, campaign.id));
    await agreedLate(campaign.id);
    const topup = await fileTopup(campaign.id);
    mark(`active-campaign topup ${topup.status}`);
    expect(topup.status, JSON.stringify(topup.body)).toBe(201);
  }, 60_000);
});
