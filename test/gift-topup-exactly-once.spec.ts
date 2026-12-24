import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { schema } from '../src/db/db.js';
import { CampaignsService } from '../src/modules/campaigns/campaigns.service.js';
import { PaymentsService } from '../src/modules/campaigns/payments.service.js';
import { CampaignPricingService } from '../src/modules/campaigns/campaign-pricing.service.js';
import { SettingsService } from '../src/modules/platform/settings.service.js';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';

/**
 * A gift campaign's fee, charged exactly once per participant across a rejection.
 *
 * The fee is a fixed amount per participant rather than a percentage, so the bill is the participant count
 * multiplied by the country's gift fee plus VAT - and the count is the thing that can go wrong. A top-up that
 * is rejected releases the participants it covered, which puts them back in the next top-up's quote: the same
 * person can legitimately appear in two payments in a row, and only the approved one may be money.
 *
 * What this asserts, in one flow: one participant is covered once, a rejected payment contributes nothing to
 * the total, and fee times participants plus VAT equals the payment the brand is actually asked for.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let campaigns: CampaignsService;
let payments: PaymentsService;
let pricing: CampaignPricingService;
let branchId: string;
let countryCode: string;
let influencerIds: string[];
let ownerUserId: string;
let next = 0;

const GIFT_FEE = 500;
const VAT_RATE_BP = 1400;

const brand = () => headers(seed.ownerToken, seed.brandId);
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 12);
  campaigns = ctx.app.get(CampaignsService);
  payments = ctx.app.get(PaymentsService);
  pricing = ctx.app.get(CampaignPricingService);
  const [owner] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'owner1@zmarketeer.com'));
  ownerUserId = owner.id;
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
  expect(influencerIds.length).toBeGreaterThan(3);
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  await ctx.app.get(SettingsService).set('billing', {
    feeRateBp: 1000,
    // The initial receipt needs a transfer account to be configured; the top-up path does not read it.
    bank: { bankName: 'بنك', accountName: 'ZMarketeer', iban: 'EG380019000500000000263180002' },
  });
  // The fixed fee per participant and the VAT the country charges on it: both are what the bill is built from.
  await ctx.db
    .update(schema.countries)
    .set({ giftFeeAmount: GIFT_FEE, vatEnabled: true, taxRateBp: VAT_RATE_BP })
    .where(eq(schema.countries.code, countryCode));
});

const influencer = () => influencerIds[next++ % influencerIds.length];

/** The VAT the platform adds, computed the way the pricing path computes it: on the fee, not on the gift. */
const vatOn = (fee: number) => Math.round((fee * VAT_RATE_BP) / 10_000);

async function giftCampaign(status: 'ACTIVE' | 'AWAITING_PAYMENT' = 'ACTIVE') {
  const [campaign] = await ctx.db
    .insert(schema.campaigns)
    .values({
      brandId: seed.brandId,
      name: `gift ${Math.random()}`,
      status,
      currency: 'EGP',
      compensation: 'GIFT',
      budget: null,
      amountPerInfluencer: null,
      paymentModel: 'PER_INFLUENCER',
    })
    .returning();
  await ctx.db.insert(schema.campaignBranches).values({ campaignId: campaign.id, branchId });
  // The participant the first payment already covered: completed before the campaign went live.
  await ctx.db.insert(schema.invitations).values({
    campaignId: campaign.id,
    influencerId: influencer(),
    status: 'COMPLETED',
    offerNet: null,
    lateAddition: false,
  });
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
  const [agreed] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, row.id));
  expect(agreed.status).toBe('ACCEPTED');
  return agreed;
}

const fileTopup = (campaignId: string) =>
  request(ctx.http()).post(`/v1/brand/campaigns/${campaignId}/topup`).set(brand()).send({ receiptKey: 'receipts/topup.png', reference: 'T-1' });
const verify = (paymentId: string) => request(ctx.http()).post(`/v1/admin/payments/${paymentId}/verify`).set(admin()).send({});
const approve = (paymentId: string) => request(ctx.http()).post(`/v1/admin/payments/${paymentId}/approve`).set(admin()).send({});
const rejectTopup = (paymentId: string, note = 'الإيصال مش واضح') =>
  request(ctx.http()).post(`/v1/admin/payments/${paymentId}/reject`).set(admin()).send({ note });

const invitations = (campaignId: string) =>
  ctx.db.select().from(schema.invitations).where(eq(schema.invitations.campaignId, campaignId));
const paymentRows = (campaignId: string) =>
  ctx.db.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.campaignId, campaignId));

describe('a gift fee across a rejected top-up', () => {
  it('bills the overlapping participant once, and the bill is fee times participants plus VAT', async () => {
    const campaign = await giftCampaign();
    const first = await agreedLate(campaign.id);

    const filed = await fileTopup(campaign.id);
    expect(filed.status, JSON.stringify(filed.body)).toBe(201);
    // One late participant, so one fee and the VAT on it.
    expect(filed.body.amount).toBe(GIFT_FEE + vatOn(GIFT_FEE));

    const rejected = await rejectTopup(filed.body.id);
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(201);
    // A rejection puts the participant back in the quote: she is unpaid again, not half-charged.
    const [released] = (await invitations(campaign.id)).filter((row) => row.id === first.id);
    expect(released.topupPaymentId).toBeNull();

    // A second participant agrees while the first is unpaid again. The next top-up covers both.
    const second = await agreedLate(campaign.id);
    const refiled = await fileTopup(campaign.id);
    expect(refiled.status, JSON.stringify(refiled.body)).toBe(201);

    const fee = GIFT_FEE * 2;
    expect(refiled.body).toMatchObject({
      amount: fee + vatOn(fee),
      influencerCost: 0,
      serviceFee: fee,
      vatAmount: vatOn(fee),
      status: 'SUBMITTED',
    });

    // The participant who was in the rejected payment is covered by the new one, and only by that one.
    const rows = await invitations(campaign.id);
    const covered = rows.filter((row) => row.topupPaymentId !== null);
    expect(covered.map((row) => row.id).sort()).toEqual([first.id, second.id].sort());
    expect(new Set(covered.map((row) => row.id)).size).toBe(covered.length);
    expect(covered.every((row) => row.topupPaymentId === refiled.body.id)).toBe(true);

    // And the money: the rejected payment is not part of the bill, so the total is the one live payment.
    const filed_ = await paymentRows(campaign.id);
    const live = filed_.filter((row) => row.status !== 'REJECTED');
    expect(live).toHaveLength(1);
    const billed = live.reduce((total, row) => total + row.amount, 0);
    expect(billed).toBe(GIFT_FEE * 2 + vatOn(GIFT_FEE * 2));
    // Nothing was charged twice: no participant appears in two live payments, because there is one live payment.
    expect(live[0].id).toBe(refiled.body.id);
  }, 120_000);

  it('does not bill an approved participant again when a later participant is added', async () => {
    const campaign = await giftCampaign();
    const first = await agreedLate(campaign.id);
    const filed = await fileTopup(campaign.id);
    expect(filed.status, JSON.stringify(filed.body)).toBe(201);
    expect((await verify(filed.body.id)).status).toBe(201);
    expect((await approve(filed.body.id)).status).toBe(201);

    // She is paid for now. The next top-up covers the newcomer and nobody else.
    const second = await agreedLate(campaign.id);
    const next_ = await fileTopup(campaign.id);
    expect(next_.status, JSON.stringify(next_.body)).toBe(201);
    expect(next_.body.amount).toBe(GIFT_FEE + vatOn(GIFT_FEE));

    const covered = (await invitations(campaign.id)).filter((row) => row.topupPaymentId !== null);
    const byId = new Map(covered.map((row) => [row.id, row.topupPaymentId]));
    expect(byId.get(first.id)).toBe(filed.body.id);
    expect(byId.get(second.id)).toBe(next_.body.id);

    const billed = (await paymentRows(campaign.id))
      .filter((row) => row.status !== 'REJECTED')
      .reduce((total, row) => total + row.amount, 0);
    expect(billed).toBe(GIFT_FEE * 2 + vatOn(GIFT_FEE) * 2);
  }, 120_000);

  it('keeps the numbers a paid campaign was charged on, and they do not move when the country fee does', async () => {
    const campaign = await giftCampaign('AWAITING_PAYMENT');
    // The initial receipt: one completed participant, so the fee is one unit and the VAT on it.
    const paid = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaign.id}/payment`)
      .set(brand())
      .send({ receiptKey: 'receipts/initial.png', reference: 'P-1' });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    expect(paid.body).toMatchObject({ amount: GIFT_FEE + vatOn(GIFT_FEE), serviceFee: GIFT_FEE, vatAmount: vatOn(GIFT_FEE) });

    // Approval is the state a brand lives with, so the read-back is asserted after it, not after submit.
    expect((await verify(paid.body.id)).status).toBe(201);
    expect((await approve(paid.body.id)).status).toBe(201);

    const read = await payments.costRead(campaign.id);
    // Read back from the stored row: the total, the fee per participant it was built from, and the count.
    expect(read).toMatchObject({
      source: 'payment',
      totalDue: paid.body.amount,
      feeAmount: GIFT_FEE,
      vatAmount: vatOn(GIFT_FEE),
      giftFeeAmount: GIFT_FEE,
      giftParticipants: 1,
    });

    // The country's fee moves after the brand has paid. The receipt must not follow it.
    await ctx.db.update(schema.countries).set({ giftFeeAmount: 900 }).where(eq(schema.countries.code, countryCode));
    const after = await payments.costRead(campaign.id);
    expect(after).toMatchObject({ totalDue: paid.body.amount, feeAmount: GIFT_FEE, giftFeeAmount: GIFT_FEE, giftParticipants: 1 });
  }, 120_000);

  it('reports an unknown basis as unknown, not as nobody billed', async () => {
    const campaign = await giftCampaign('AWAITING_PAYMENT');
    // A receipt from before these columns existed: it charged a positive fee and never recorded what on.
    const [legacy] = await ctx.db
      .insert(schema.campaignPayments)
      .values({
        campaignId: campaign.id,
        amount: 1_140,
        budget: 0,
        currency: 'EGP',
        influencerCost: 0,
        serviceFee: 1_000,
        vatAmount: 140,
        vatRateBp: VAT_RATE_BP,
        receiptKey: 'receipts/legacy.png',
        reference: 'P-0',
        submittedByUserId: ownerUserId,
      })
      .returning();
    expect(legacy.id).toBeTruthy();

    const read = (await payments.costRead(campaign.id)) as unknown as {
      source: string;
      totalDue: number | null;
      feeAmount: number | null;
      giftFeeAmount: number | null;
      giftParticipants: number | null;
    };
    expect(read.source).toBe('payment');
    // The total it charged stands; the basis is unknown, and zero would be a claim that it billed nobody.
    expect(read.totalDue).toBe(1_140);
    expect(read.feeAmount).toBe(1_000);
    expect(read.giftFeeAmount).toBeNull();
    expect(read.giftParticipants).toBeNull();
  }, 120_000);

  it('leaves the screen and the filed payment agreeing on the same figure', async () => {
    const campaign = await giftCampaign();
    await agreedLate(campaign.id);
    const filed = await fileTopup(campaign.id);
    expect(filed.status).toBe(201);

    const read = await payments.costRead(campaign.id);
    // The screen reads the saved payment, so the figure on it and the figure filed are the same number.
    expect(read.totalDue).toBe(filed.body.amount);
    expect(read).toMatchObject({ influencerCost: 0, feeAmount: filed.body.serviceFee, vatAmount: filed.body.vatAmount });
  }, 120_000);

  it('refuses a second top-up while the first is still waiting, so the same participants cannot be filed twice', async () => {
    const campaign = await giftCampaign();
    await agreedLate(campaign.id);
    const filed = await fileTopup(campaign.id);
    expect(filed.status).toBe(201);

    const again = await fileTopup(campaign.id);
    // Either answer is honest - nothing left unpaid, or a standing payment - but never a second live bill.
    expect([409]).toContain(again.status);
    const live = (await paymentRows(campaign.id)).filter((row) => row.status !== 'REJECTED');
    expect(live).toHaveLength(1);
  }, 120_000);
});

describe('the fee is recorded per participant, once', () => {
  const accruals = (campaignId: string) =>
    ctx.db.select().from(schema.campaignGiftFeeAccruals).where(eq(schema.campaignGiftFeeAccruals.campaignId, campaignId));

  it('writes one row per charged participant when the receipt is approved, and the summary shows the breakdown', async () => {
    const campaign = await giftCampaign('AWAITING_PAYMENT');
    const paid = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaign.id}/payment`)
      .set(brand())
      .send({ receiptKey: 'receipts/initial.png', reference: 'P-1' });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    expect((await verify(paid.body.id)).status).toBe(201);
    expect((await approve(paid.body.id)).status).toBe(201);

    const rows = await accruals(campaign.id);
    // One completed participant in this campaign, so one row, carrying the fee it was charged at.
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ paymentId: paid.body.id, amount: GIFT_FEE, currency: 'EGP' });

    // A past receipt reads as a total and its parts, not a total alone.
    const summary = await request(ctx.http()).get(`/v1/brand/campaigns/${campaign.id}/payment`).set(brand());
    expect(summary.status, JSON.stringify(summary.body)).toBe(200);
    expect(summary.body.payment).toMatchObject({
      id: paid.body.id,
      amount: paid.body.amount,
      serviceFee: GIFT_FEE,
      vatAmount: vatOn(GIFT_FEE),
      giftFeeAmount: GIFT_FEE,
      giftParticipants: 1,
    });
  }, 120_000);

  it('does not charge the same participant twice, whichever door the money came through', async () => {
    const campaign = await giftCampaign('AWAITING_PAYMENT');
    const paid = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaign.id}/payment`)
      .set(brand())
      .send({ receiptKey: 'receipts/initial.png', reference: 'P-1' });
    expect(paid.status).toBe(201);
    expect((await verify(paid.body.id)).status).toBe(201);
    expect((await approve(paid.body.id)).status).toBe(201);

    const [first] = await accruals(campaign.id);
    // The same participant cannot be recorded a second time: the key is the participant, not the payment.
    await expect(
      ctx.db.insert(schema.campaignGiftFeeAccruals).values({
        campaignId: campaign.id,
        invitationId: first.invitationId,
        paymentId: paid.body.id,
        amount: GIFT_FEE,
        currency: 'EGP',
      }),
    ).rejects.toThrow();

    // And the cost no longer counts her, so a resubmitted receipt would not multiply by her either. The
    // payment read still reports the count it was charged at, which is the receipt's own figure.
    const cost = await pricing.influencerCost(campaign.id);
    expect(cost.completedInvitations).toBe(0);
  }, 120_000);
});
