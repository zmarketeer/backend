import { and, eq, inArray } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { schema } from '../src/db/db.js';
import { CampaignsService } from '../src/modules/campaigns/campaigns.service.js';
import { PaymentsService } from '../src/modules/campaigns/payments.service.js';
import { SettlementsService } from '../src/modules/campaigns/settlements.service.js';
import { BrandLedgerService } from '../src/modules/wallet/brand-ledger.service.js';
import { SettingsService } from '../src/modules/platform/settings.service.js';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';

/**
 * Adding an influencer to a campaign whose cost is fixed, or that is running (board card #329).
 *
 * The rule under test: money moves only in the transaction that also completes the agreement and accrues the
 * settlement, so "charged with no completed invitation" and "settlement with no charge" cannot be states.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let campaigns: CampaignsService;
let settlementsService: SettlementsService;
let ledger: BrandLedgerService;
let adminUserId: string;
let ownerUserId: string;
let branchId: string;
let branchCountry: string;
let influencerIds: string[];
let next = 0;
const brand = () => headers(seed.ownerToken, seed.brandId);
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

const OFFER = 500;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 16);
  campaigns = ctx.app.get(CampaignsService);
  settlementsService = ctx.app.get(SettlementsService);
  ledger = ctx.app.get(BrandLedgerService);
  const [adminUser] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'admin@zmarketeer.com'));
  const [ownerUser] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'owner1@zmarketeer.com'));
  adminUserId = adminUser.id;
  ownerUserId = ownerUser.id;
  const [branch] = await ctx.db.select().from(schema.branches).where(eq(schema.branches.id, seed.branchIds[0]));
  branchId = branch.id;
  branchCountry = branch.countryCode as string;
  influencerIds = (
    await ctx.db
      .select({ id: schema.influencers.id })
      .from(schema.influencers)
      .where(and(eq(schema.influencers.isVisible, true), eq(schema.influencers.approvalStatus, 'APPROVED'), eq(schema.influencers.countryCode, branchCountry)))
  ).map((row) => row.id);
  expect(influencerIds.length).toBeGreaterThan(8);
}, 180000);
afterAll(async () => {
  await ctx.close();
});
beforeEach(async () => {
  await ctx.app.get(SettingsService).set('billing', { feeRateBp: 1000, bank: { bankName: '', accountName: '', iban: '' } });
});

const influencer = () => influencerIds[next++ % influencerIds.length];

async function newCampaign(status: 'ACTIVE' | 'AWAITING_PAYMENT' | 'PAUSED' | 'PAID_AWAITING_VERIFICATION' | 'COLLECTING_RESPONSES') {
  const [campaign] = await ctx.db
    .insert(schema.campaigns)
    .values({
      brandId: seed.brandId,
      name: `late ${Math.random()}`,
      status,
      currency: 'EGP',
      budget: 10_000,
      paymentModel: 'PER_INFLUENCER',
      amountPerInfluencer: OFFER,
    })
    .returning();
  await ctx.db.insert(schema.campaignBranches).values({ campaignId: campaign.id, branchId });
  return campaign;
}

async function addLate(campaignId: string, influencerId = influencer()) {
  const res = await request(ctx.http())
    .post(`/v1/brand/campaigns/${campaignId}/invitations`)
    .set(brand())
    .send({ influencerIds: [influencerId], lateAddition: true });
  return { res, influencerId };
}

async function invitation(campaignId: string, influencerId: string) {
  const [row] = await ctx.db
    .select()
    .from(schema.invitations)
    .where(and(eq(schema.invitations.campaignId, campaignId), eq(schema.invitations.influencerId, influencerId)));
  return row;
}

/** A late addition that has been invited and has agreed: the state a top-up is filed from. */
async function agreedLate(campaignId: string) {
  const { res, influencerId } = await addLate(campaignId);
  expect(res.status).toBe(201);
  const row = await invitation(campaignId, influencerId);
  await campaigns.acceptInvitation(row.id, null);
  return invitation(campaignId, influencerId);
}

const fileTransfer = (campaignId: string) =>
  request(ctx.http()).post(`/v1/brand/campaigns/${campaignId}/topup`).set(brand()).send({ receiptKey: 'receipts/topup.png', reference: 'T-1' });
const fileBalance = (campaignId: string) => request(ctx.http()).post(`/v1/brand/campaigns/${campaignId}/topup/from-balance`).set(brand()).send({});
const verify = (paymentId: string) => request(ctx.http()).post(`/v1/admin/payments/${paymentId}/verify`).set(admin()).send({});
const approve = (paymentId: string) => request(ctx.http()).post(`/v1/admin/payments/${paymentId}/approve`).set(admin()).send({});
const reject = (paymentId: string, note = 'no') => request(ctx.http()).post(`/v1/admin/payments/${paymentId}/reject`).set(admin()).send({ note });

const ledgerRows = (campaignId: string) =>
  ctx.db.select().from(schema.brandLedgerEntries).where(eq(schema.brandLedgerEntries.campaignId, campaignId));
const settlementRows = (campaignId: string) => ctx.db.select().from(schema.settlements).where(eq(schema.settlements.campaignId, campaignId));
const campaignStatus = async (id: string) => (await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, id)))[0].status;
const fund = (amount: number) =>
  ctx.db.insert(schema.brandLedgerEntries).values({
    brandId: seed.brandId,
    currency: 'EGP',
    kind: 'TRANSFER_IN',
    amount,
    reason: 'test funding',
  });

describe('who may add a participant after the cost is fixed', () => {
  it('keeps the old refusal for a running campaign when the call does not ask for a late addition, and says the path exists', async () => {
    const campaign = await newCampaign('ACTIVE');
    const res = await request(ctx.http()).post(`/v1/brand/campaigns/${campaign.id}/invitations`).set(brand()).send({ influencerIds: [influencer()] });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CAMPAIGN_COST_FIXED');
    expect(res.body.lateAdditionAvailable).toBe(true);
    expect(await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.campaignId, campaign.id))).toHaveLength(0);
  });

  it('adds a late participant to a running campaign and to one awaiting payment, flagged and pending', async () => {
    for (const status of ['ACTIVE', 'AWAITING_PAYMENT'] as const) {
      const campaign = await newCampaign(status);
      const { res, influencerId } = await addLate(campaign.id);
      expect(res.status).toBe(201);
      const row = await invitation(campaign.id, influencerId);
      expect(row).toMatchObject({ lateAddition: true, status: 'PENDING', topupPaymentId: null });
    }
  });

  it('refuses a late addition in every other state, with the same refusal as before', async () => {
    for (const status of ['PAUSED', 'PAID_AWAITING_VERIFICATION'] as const) {
      const campaign = await newCampaign(status);
      const { res } = await addLate(campaign.id);
      expect(res.status).toBe(409);
      expect(['CAMPAIGN_NOT_INVITABLE']).toContain(res.body.code);
    }
  });

  it('refuses while a receipt for the quoted total is waiting, and says the total is being paid', async () => {
    const campaign = await newCampaign('AWAITING_PAYMENT');
    await ctx.db.insert(schema.campaignPayments).values({
      campaignId: campaign.id,
      amount: 550,
      budget: 500,
      currency: 'EGP',
      feeRateBp: 1000,
      receiptKey: 'k',
      submittedByUserId: ownerUserId,
      status: 'SUBMITTED',
    });
    const { res } = await addLate(campaign.id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CAMPAIGN_TOTAL_BEING_PAID');
    expect(await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.campaignId, campaign.id))).toHaveLength(0);
  });

  it('does not bound a late addition by the campaign start date', async () => {
    const campaign = await newCampaign('ACTIVE');
    await ctx.db.update(schema.campaigns).set({ startsOn: '2020-01-01' }).where(eq(schema.campaigns.id, campaign.id));
    const { res } = await addLate(campaign.id);
    expect(res.status).toBe(201);
  });
});

describe('a late participant who agrees', () => {
  it('is agreed and unpaid: no settlement, no thread, and outside the campaign cost', async () => {
    const campaign = await newCampaign('ACTIVE');
    const row = await agreedLate(campaign.id);
    expect(row.status).toBe('ACCEPTED');
    expect(row.acceptedAt).toBeNull();
    expect(await settlementRows(campaign.id)).toHaveLength(0);
    const cost = await request(ctx.http()).get(`/v1/admin/campaigns/${campaign.id}/cost`).set(admin());
    expect(cost.status).toBe(200);
    expect(cost.body.lines).toHaveLength(0);
    expect(cost.body.influencerCost).toBe(0);
  });

  it('cannot counter-offer, cannot be completed by an admin override, and cannot be cancelled underneath a top-up', async () => {
    const campaign = await newCampaign('ACTIVE');
    const { influencerId } = await addLate(campaign.id);
    const row = await invitation(campaign.id, influencerId);
    await expect(campaigns.proposePrice(row.id, 400, null)).rejects.toMatchObject({ response: { code: 'LATE_ADDITION_FIXED_PRICE' } });
    await campaigns.acceptInvitation(row.id, null);
    await expect(campaigns.setInvitationStatus(row.id, 'COMPLETED', null)).rejects.toMatchObject({ response: { code: 'LATE_ADDITION_NOT_PAID' } });
    expect(await settlementRows(campaign.id)).toHaveLength(0);
    expect((await invitation(campaign.id, influencerId)).status).toBe('ACCEPTED');

    const filed = await fileTransfer(campaign.id);
    expect(filed.status).toBe(201);
    await expect(campaigns.setInvitationStatus(row.id, 'CANCELED', null)).rejects.toMatchObject({ response: { code: 'LATE_ADDITION_IN_PAYMENT' } });
  });

  it('is not expired by the campaign\'s own receipt', async () => {
    await ctx.app.get(SettingsService).set('billing', { feeRateBp: 1000, bank: { bankName: 'بنك مصر', accountName: 'ZMarketeer', iban: 'EG380019000500000000263180002' } });
    const campaign = await newCampaign('AWAITING_PAYMENT');
    const row = await agreedLate(campaign.id);
    // the campaign's own cost needs one agreed invitation of its own to be payable
    const [mine] = await ctx.db
      .insert(schema.invitations)
      .values({ campaignId: campaign.id, influencerId: influencer(), status: 'COMPLETED', offerNet: OFFER })
      .returning();
    const res = await request(ctx.http()).post(`/v1/brand/campaigns/${campaign.id}/payment`).set(brand()).send({ receiptKey: 'receipts/main.png' });
    expect(res.status).toBe(201);
    expect(res.body.amount).toBe(550);
    expect((await invitation(campaign.id, row.influencerId)).status).toBe('ACCEPTED');
    expect(mine.id).toBeTruthy();
  });
});

describe('filing a top-up', () => {
  it('prices only the late rows, with the same fee arithmetic, and attaches them', async () => {
    const campaign = await newCampaign('ACTIVE');
    const row = await agreedLate(campaign.id);
    const quote = await request(ctx.http()).get(`/v1/brand/campaigns/${campaign.id}/topup`).set(brand());
    expect(quote.body).toMatchObject({ influencerCost: OFFER, feeAmount: 50, totalDue: 550, currency: 'EGP' });
    const filed = await fileTransfer(campaign.id);
    expect(filed.status).toBe(201);
    const [payment] = await ctx.db.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.campaignId, campaign.id));
    expect(payment).toMatchObject({ kind: 'TOPUP', status: 'SUBMITTED', amount: 550, influencerCost: OFFER, serviceFee: 50, fundingSource: 'TRANSFER' });
    expect((await invitation(campaign.id, row.influencerId)).topupPaymentId).toBe(payment.id);
    // nothing moved: not the campaign, not the wallet, not the agreement
    expect(await campaignStatus(campaign.id)).toBe('ACTIVE');
    expect(await ledgerRows(campaign.id)).toHaveLength(0);
    expect((await invitation(campaign.id, row.influencerId)).status).toBe('ACCEPTED');
  });

  it('names the influencer a top-up pays for on the admin queue row, so nobody approves money for an unnamed person', async () => {
    const campaign = await newCampaign('ACTIVE');
    const row = await agreedLate(campaign.id);
    const filed = await fileTransfer(campaign.id);
    expect(filed.status).toBe(201);

    const queue = await request(ctx.http()).get('/v1/admin/payments').set(admin());
    expect(queue.status).toBe(200);
    const mine = queue.body.items.find((item: any) => item.id === filed.body.id);
    expect(mine).toBeTruthy();
    expect(mine.kind).toBe('TOPUP');
    expect(mine.coveredInvitations).toHaveLength(1);
    // Her actual name, not "some string": a matcher that passes on any value would let a wrong name through,
    // which is the whole failure this row exists to prevent.
    const [hers] = await ctx.db
      .select({ displayName: schema.influencers.displayName })
      .from(schema.influencers)
      .where(eq(schema.influencers.id, row.influencerId));
    expect(mine.coveredInvitations[0]).toMatchObject({
      invitationId: row.id,
      influencerId: row.influencerId,
      offerNet: OFFER,
      displayName: hers.displayName,
    });
  });

  it('answers a campaign payment with no covered agreements, because it covers none in particular', async () => {
    await ctx.app.get(SettingsService).set('billing', { feeRateBp: 1000, bank: { bankName: 'بنك مصر', accountName: 'ZMarketeer', iban: 'EG380019000500000000263180002' } });
    const campaign = await newCampaign('AWAITING_PAYMENT');
    await ctx.db
      .insert(schema.invitations)
      .values({ campaignId: campaign.id, influencerId: influencer(), status: 'COMPLETED', offerNet: OFFER });
    const submitted = await request(ctx.http()).post(`/v1/brand/campaigns/${campaign.id}/payment`).set(brand()).send({ receiptKey: 'receipts/main.png' });
    expect(submitted.status).toBe(201);

    const queue = await request(ctx.http()).get('/v1/admin/payments').set(admin());
    const mine = queue.body.items.find((item: any) => item.id === submitted.body.id);
    expect(mine.kind).toBe('CAMPAIGN');
    expect(mine.coveredInvitations).toBeNull();
  });

  it('answers the standing top-up beside an empty quote, so a filed payment never reads as nobody added late', async () => {
    const campaign = await newCampaign('ACTIVE');
    await agreedLate(campaign.id);

    // Before anything is filed: a quote and no standing payment.
    const before = await request(ctx.http()).get(`/v1/brand/campaigns/${campaign.id}/topup`).set(brand());
    expect(before.body.rows).toHaveLength(1);
    expect(before.body.standingTopup).toBeNull();

    const filed = await fileTransfer(campaign.id);
    expect(filed.status).toBe(201);

    // After filing: nothing left to quote, and the payment the brand just made is the answer the screen needs.
    const after = await request(ctx.http()).get(`/v1/brand/campaigns/${campaign.id}/topup`).set(brand());
    expect(after.status).toBe(200);
    expect(after.body.rows).toEqual([]);
    expect(after.body.totalDue).toBeNull();
    const [filedRow] = await ctx.db.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.id, filed.body.id));
    expect(after.body.standingTopup).toMatchObject({
      id: filed.body.id,
      amount: 550,
      currency: 'EGP',
      status: 'SUBMITTED',
      reviewNote: null,
      // The filing time is the row's own, so a screen that shows it is showing the time the brand filed.
      submittedAt: filedRow.submittedAt.toISOString(),
    });
  });

  it('shows a rejected top-up with the note that says what to fix, instead of going silent', async () => {
    const campaign = await newCampaign('ACTIVE');
    await agreedLate(campaign.id);
    const filed = await fileTransfer(campaign.id);
    expect((await reject(filed.body.id, 'الإيصال مش واضح')).status).toBe(201);

    const quote = await request(ctx.http()).get(`/v1/brand/campaigns/${campaign.id}/topup`).set(brand());
    const [rejectedRow] = await ctx.db.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.id, filed.body.id));
    expect(quote.body.standingTopup).toMatchObject({
      id: filed.body.id,
      status: 'REJECTED',
      reviewNote: 'الإيصال مش واضح',
      reviewedAt: rejectedRow.reviewedAt!.toISOString(),
    });
  });

  it('refuses a second top-up while one waits, and one with nobody to pay for', async () => {
    const campaign = await newCampaign('ACTIVE');
    expect((await fileTransfer(campaign.id)).body.code).toBe('NO_LATE_ADDITIONS_TO_PAY');
    await agreedLate(campaign.id);
    expect((await fileTransfer(campaign.id)).status).toBe(201);
    await agreedLate(campaign.id);
    const second = await fileTransfer(campaign.id);
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('TOPUP_ALREADY_SUBMITTED');
  });

  it('does not change what the campaign\'s own payment reads', async () => {
    const campaign = await newCampaign('ACTIVE');
    await agreedLate(campaign.id);
    await fileTransfer(campaign.id);
    const summary = await request(ctx.http()).get(`/v1/brand/campaigns/${campaign.id}/payment`).set(brand());
    expect(summary.status).toBe(200);
    expect(summary.body.payment ?? null).toBeNull();
    const forCampaign = await request(ctx.http()).get(`/v1/admin/campaigns/${campaign.id}/payment`).set(admin());
    expect(forCampaign.body.payment).toBeNull();
    const cost = await request(ctx.http()).get(`/v1/admin/campaigns/${campaign.id}/cost`).set(admin());
    expect(cost.body).toMatchObject({ source: 'provisional', paymentId: null });
  });

  it('lets the campaign still file its own receipt while a top-up exists, and prices it without the late row', async () => {
    await ctx.app.get(SettingsService).set('billing', { feeRateBp: 1000, bank: { bankName: 'بنك مصر', accountName: 'ZMarketeer', iban: 'EG380019000500000000263180002' } });
    const campaign = await newCampaign('AWAITING_PAYMENT');
    await ctx.db.insert(schema.invitations).values({ campaignId: campaign.id, influencerId: influencer(), status: 'COMPLETED', offerNet: 1000 });
    await agreedLate(campaign.id);
    const topup = await fileTransfer(campaign.id);
    expect(topup.status).toBe(201);
    await verify(topup.body.id);
    expect((await approve(topup.body.id)).status).toBe(201);
    // the late row is COMPLETED now, and the campaign's own total is still its own 1,000 plus fee
    const res = await request(ctx.http()).post(`/v1/brand/campaigns/${campaign.id}/payment`).set(brand()).send({ receiptKey: 'receipts/main.png' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ kind: 'CAMPAIGN', amount: 1100, influencerCost: 1000 });
    const cost = await request(ctx.http()).get(`/v1/admin/campaigns/${campaign.id}/cost`).set(admin());
    expect(cost.body.lines).toHaveLength(1);
    expect(cost.body.influencerCost).toBe(1000);
    const summary = await request(ctx.http()).get(`/v1/brand/campaigns/${campaign.id}/payment`).set(brand());
    expect(summary.body.payment?.id).toBe(res.body.id);
  });
});

describe('approving a top-up', () => {
  it('refuses a transfer nobody has checked landed', async () => {
    const campaign = await newCampaign('ACTIVE');
    await agreedLate(campaign.id);
    const filed = await fileTransfer(campaign.id);
    const res = await approve(filed.body.id);
    expect(res.status).toBe(409);
    expect(await settlementRows(campaign.id)).toHaveLength(0);
  });

  it('moves the money, completes the agreement and accrues the settlement together, and leaves the campaign state alone', async () => {
    const campaign = await newCampaign('ACTIVE');
    const row = await agreedLate(campaign.id);
    const filed = await fileTransfer(campaign.id);
    expect((await verify(filed.body.id)).status).toBe(201);
    const res = await approve(filed.body.id);
    expect(res.status).toBe(201);

    const done = await invitation(campaign.id, row.influencerId);
    expect(done.status).toBe('COMPLETED');
    expect(done.acceptedAt).not.toBeNull();
    const settlements = await settlementRows(campaign.id);
    expect(settlements).toHaveLength(1);
    expect(settlements[0]).toMatchObject({ invitationId: row.id, amount: OFFER, status: 'ACCRUED' });
    const money = await ledgerRows(campaign.id);
    expect(money.map((entry) => [entry.kind, entry.amount, entry.paymentId]).sort()).toEqual(
      [['SPEND', 550, filed.body.id], ['TRANSFER_IN', 550, filed.body.id]].sort(),
    );
    expect(await campaignStatus(campaign.id)).toBe('ACTIVE');
    const [payment] = await ctx.db.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.id, filed.body.id));
    expect(payment.status).toBe('APPROVED');
  });

  it('charges nobody and completes nobody when any part of the approval fails (the same-transaction link)', async () => {
    const campaign = await newCampaign('ACTIVE');
    await agreedLate(campaign.id);
    await agreedLate(campaign.id);
    const filed = await fileTransfer(campaign.id);
    await verify(filed.body.id);
    // The second settlement fails: everything the first one and the money did must roll back with it.
    const real = settlementsService.accrue.bind(settlementsService);
    let calls = 0;
    const spy = vi.spyOn(settlementsService, 'accrue').mockImplementation(async (tx: any, id: string) => {
      calls += 1;
      if (calls === 2) throw new Error('settlement write failed');
      return real(tx, id);
    });
    const res = await approve(filed.body.id);
    spy.mockRestore();
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(calls).toBe(2);
    const [payment] = await ctx.db.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.id, filed.body.id));
    expect(payment.status).toBe('SUBMITTED');
    expect(await ledgerRows(campaign.id)).toHaveLength(0);
    expect(await settlementRows(campaign.id)).toHaveLength(0);
    const rows = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.campaignId, campaign.id));
    expect(rows.map((r) => r.status)).toEqual(['ACCEPTED', 'ACCEPTED']);
  });

  it('refuses to approve a top-up whose quote no longer matches the agreed amounts', async () => {
    const campaign = await newCampaign('ACTIVE');
    const row = await agreedLate(campaign.id);
    const filed = await fileTransfer(campaign.id);
    await verify(filed.body.id);
    await ctx.db.update(schema.invitations).set({ offerNet: OFFER + 100 }).where(eq(schema.invitations.id, row.id));
    const res = await approve(filed.body.id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('TOPUP_OUT_OF_DATE');
    expect(await ledgerRows(campaign.id)).toHaveLength(0);
    expect(await settlementRows(campaign.id)).toHaveLength(0);
  });

  it('names the missing figure when the refusal is a stored zero, not a change in what was agreed', async () => {
    const campaign = await newCampaign('ACTIVE');
    await agreedLate(campaign.id);
    const filed = await fileTransfer(campaign.id);
    await verify(filed.body.id);
    // The stored zero this whole card is about: the payment took the brand's money and recorded no cost.
    await ctx.db.update(schema.campaignPayments).set({ influencerCost: 0 }).where(eq(schema.campaignPayments.id, filed.body.id));

    const res = await approve(filed.body.id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('TOPUP_OUT_OF_DATE');
    // Two causes reach the same refusal, and they send an operator to two different places. Telling them the
    // agreed amounts changed sends them to check agreements that are correct, and then to distrust the screen.
    expect(res.body.message).toContain('no influencer cost recorded');
    expect(res.body.message).not.toContain('The agreed amounts changed');
    expect(res.body).toMatchObject({ storedInfluencerCost: 0, actualInfluencerCost: OFFER });
  });

  it('refuses to approve when the campaign is no longer running, and the admin can still reject', async () => {
    const campaign = await newCampaign('ACTIVE');
    await agreedLate(campaign.id);
    const filed = await fileTransfer(campaign.id);
    await verify(filed.body.id);
    await ctx.db.update(schema.campaigns).set({ status: 'CANCELED' }).where(eq(schema.campaigns.id, campaign.id));
    const res = await approve(filed.body.id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CAMPAIGN_NOT_PAYABLE');
    expect(await ledgerRows(campaign.id)).toHaveLength(0);
    expect((await reject(filed.body.id, 'campaign cancelled')).status).toBe(201);
  });
});

describe('rejecting a top-up', () => {
  it('returns the rows to agreed and unpaid, charges nothing, and lets the brand file again', async () => {
    const campaign = await newCampaign('ACTIVE');
    const row = await agreedLate(campaign.id);
    const filed = await fileTransfer(campaign.id);
    expect((await reject(filed.body.id, 'receipt unreadable')).status).toBe(201);
    const back = await invitation(campaign.id, row.influencerId);
    expect(back).toMatchObject({ status: 'ACCEPTED', topupPaymentId: null, lateAddition: true });
    expect(await ledgerRows(campaign.id)).toHaveLength(0);
    expect(await settlementRows(campaign.id)).toHaveLength(0);
    expect(await campaignStatus(campaign.id)).toBe('ACTIVE');
    expect((await fileTransfer(campaign.id)).status).toBe(201);
  });
});

describe('a campaign cancelled with late rows unpaid', () => {
  it('closes the unpaid late rows with it, rejects the waiting top-up, and owes and moves nothing', async () => {
    const campaign = await newCampaign('ACTIVE');
    const first = await agreedLate(campaign.id);
    const filed = await fileTransfer(campaign.id);
    expect(filed.status).toBe(201);
    const second = await agreedLate(campaign.id);
    await campaigns.adminTransition(campaign.id, 'CANCELED');
    expect(await campaignStatus(campaign.id)).toBe('CANCELED');
    expect((await invitation(campaign.id, first.influencerId)).status).toBe('CANCELED');
    expect((await invitation(campaign.id, second.influencerId)).status).toBe('CANCELED');
    expect((await invitation(campaign.id, first.influencerId)).topupPaymentId).toBeNull();
    const [payment] = await ctx.db.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.id, filed.body.id));
    expect(payment.status).toBe('REJECTED');
    expect(await ledgerRows(campaign.id)).toHaveLength(0);
    expect(await settlementRows(campaign.id)).toHaveLength(0);
    const audit = await ctx.db.select().from(schema.auditEvents).where(and(eq(schema.auditEvents.action, 'INVITATION_CANCELED'), eq(schema.auditEvents.subjectId, first.id)));
    expect(audit).toHaveLength(1);
  });

  it('leaves a paid late row alone: it was completed by its top-up and settles like any other', async () => {
    const campaign = await newCampaign('ACTIVE');
    const row = await agreedLate(campaign.id);
    const filed = await fileTransfer(campaign.id);
    await verify(filed.body.id);
    await approve(filed.body.id);
    await campaigns.adminTransition(campaign.id, 'CANCELED');
    expect((await invitation(campaign.id, row.influencerId)).status).toBe('COMPLETED');
  });
});

describe('the close, on the two doors a late row can be left behind', () => {
  it('closes an unpaid late row when the campaign completes, not only when it is cancelled', async () => {
    const campaign = await newCampaign('ACTIVE');
    const row = await agreedLate(campaign.id);
    const filed = await fileTransfer(campaign.id);
    expect(filed.status).toBe(201);
    await campaigns.adminTransition(campaign.id, 'COMPLETED');
    expect(await campaignStatus(campaign.id)).toBe('COMPLETED');
    const closed = await invitation(campaign.id, row.influencerId);
    expect(closed.status).toBe('CANCELED');
    expect(closed.topupPaymentId).toBeNull();
    const [payment] = await ctx.db.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.id, filed.body.id));
    // The top-up could never be approved against a completed campaign, so it is rejected rather than left waiting.
    expect(payment.status).toBe('REJECTED');
    expect(await settlementRows(campaign.id)).toHaveLength(0);
    expect(await ledgerRows(campaign.id)).toHaveLength(0);
    const audit = await ctx.db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.action, 'INVITATION_CANCELED'), eq(schema.auditEvents.subjectId, row.id)));
    expect(audit).toHaveLength(1);
    expect(audit[0].metadata).toMatchObject({ reason: 'CAMPAIGN_COMPLETED_BEFORE_TOPUP_PAID' });
  });

  it('refuses to split a refund when a campaign has two approved payments, and says which code', async () => {
    const campaign = await newCampaign('ACTIVE');
    const influencerId = influencer();
    const [agreed] = await ctx.db
      .insert(schema.invitations)
      .values({ campaignId: campaign.id, influencerId, branchId, status: 'COMPLETED', offerNet: OFFER, priceApprovedAt: new Date() })
      .returning();
    await ctx.db.transaction((tx) => settlementsService.accrue(tx as never, agreed.id));
    expect(await settlementRows(campaign.id)).toHaveLength(1);
    // Two approved payments of the campaign's own kind. `submit` and `payFromBalance` refuse to create the second,
    // so this is the shape a rule living only in those two callers would let through.
    for (const amount of [550, 600]) {
      await ctx.db.insert(schema.campaignPayments).values({
        campaignId: campaign.id,
        amount,
        budget: 500,
        currency: 'EGP',
        feeRateBp: 1000,
        influencerCost: 500,
        serviceFee: 50,
        vatAmount: 0,
        vatRateBp: 0,
        receiptKey: `k-${amount}`,
        submittedByUserId: ownerUserId,
        status: 'APPROVED',
        kind: 'CAMPAIGN',
      });
    }
    await campaigns.adminTransition(campaign.id, 'CANCELED');
    expect(await ctx.db.select().from(schema.campaignReleases).where(eq(schema.campaignReleases.campaignId, campaign.id))).toHaveLength(0);
    const [skipped] = await ctx.db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.action, 'CAMPAIGN_RELEASE_SKIPPED'), eq(schema.auditEvents.subjectId, campaign.id)));
    expect(skipped?.toValue).toMatchObject({ code: 'PAYMENT_ATTRIBUTION_AMBIGUOUS' });
  });

  it('approves a top-up even when the notification after the commit fails', async () => {
    const campaign = await newCampaign('ACTIVE');
    await agreedLate(campaign.id);
    const filed = await fileTransfer(campaign.id);
    await verify(filed.body.id);
    const payments = ctx.app.get(PaymentsService);
    const notifications = (payments as unknown as { notifications: { emit: (...args: unknown[]) => Promise<unknown> } }).notifications;
    const real = notifications.emit;
    notifications.emit = vi.fn().mockRejectedValue(new Error('journal down'));
    try {
      const approved = await approve(filed.body.id);
      // The money moved and the agreements completed; a bell that failed is logged, not returned as a 500.
      expect(approved.status).toBeLessThan(300);
      const [payment] = await ctx.db.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.id, filed.body.id));
      expect(payment.status).toBe('APPROVED');
      expect(await settlementRows(campaign.id)).toHaveLength(1);
    } finally {
      notifications.emit = real;
    }
  });
});

describe('a top-up paid from the brand balance', () => {
  it('still waits for the platform: nothing moves until approval, and the approval debits once', async () => {
    const campaign = await newCampaign('ACTIVE');
    await agreedLate(campaign.id);
    await fund(10_000);
    const filed = await fileBalance(campaign.id);
    expect(filed.status).toBe(201);
    expect(filed.body.fundingSource ?? 'BALANCE').toBe('BALANCE');
    expect((await ledgerRows(campaign.id)).filter((e) => e.paymentId === filed.body.id)).toHaveLength(0);
    expect((await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.campaignId, campaign.id)))[0].status).toBe('ACCEPTED');
    // a balance top-up has no transfer to verify
    const res = await approve(filed.body.id);
    expect(res.status).toBe(201);
    const money = (await ledgerRows(campaign.id)).filter((e) => e.paymentId === filed.body.id);
    expect(money.map((e) => [e.kind, e.amount])).toEqual([['SPEND', 550]]);
    expect(await settlementRows(campaign.id)).toHaveLength(1);
  });

  it('refuses at filing when the balance is short, and again at approval if it was spent meanwhile', async () => {
    const poor = await newCampaign('ACTIVE');
    await agreedLate(poor.id);
    const available = async () => (await ledger.figures(ctx.db, seed.brandId)).find((f) => f.currency === 'EGP')?.available ?? 0;
    const spendTo = async (target: number) => {
      const now = await available();
      if (now > target) {
        await ctx.db.insert(schema.brandLedgerEntries).values({ brandId: seed.brandId, currency: 'EGP', kind: 'SPEND', amount: now - target, reason: 'test: leave a small balance' });
      }
    };
    await spendTo(100);
    const short = await fileBalance(poor.id);
    expect(short.status).toBe(409);
    expect(short.body.code).toBe('BRAND_BALANCE_SHORT');
    expect((await ctx.db.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.campaignId, poor.id)))).toHaveLength(0);
    await fund(1_000);
    const filed = await fileBalance(poor.id);
    expect(filed.status).toBe(201);
    // the balance is spent before the platform looks
    await spendTo(100);
    const res = await approve(filed.body.id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('BRAND_BALANCE_SHORT');
    expect(await settlementRows(poor.id)).toHaveLength(0);
    expect((await ctx.db.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.id, filed.body.id)))[0].status).toBe('SUBMITTED');
  });
});

/**
 * The close refund with two payments. The campaign paid 1,000 of influencer cost at a 10% fee, and a late addition
 * was later paid by a top-up of 500 at a 20% fee (the rate moved between the two payments). One main row of 600
 * was consumed; 400 of the main payment was never used. The late row of 500 was consumed in full.
 */
describe('the close refund with a top-up', () => {
  async function closedCampaign(options: { lateTopupId?: 'none' | 'topup' } = {}) {
    const campaign = await newCampaign('ACTIVE');
    const [main] = await ctx.db
      .insert(schema.campaignPayments)
      .values({
        campaignId: campaign.id, kind: 'CAMPAIGN', amount: 1100, budget: 1000, influencerCost: 1000, serviceFee: 100, feeRateBp: 1000,
        currency: 'EGP', receiptKey: 'k', submittedByUserId: ownerUserId, status: 'APPROVED',
      })
      .returning();
    const [topup] = await ctx.db
      .insert(schema.campaignPayments)
      .values({
        campaignId: campaign.id, kind: 'TOPUP', amount: 600, budget: 500, influencerCost: 500, serviceFee: 100, feeRateBp: 2000,
        currency: 'EGP', receiptKey: 'k', submittedByUserId: ownerUserId, status: 'APPROVED',
      })
      .returning();
    const mk = async (amount: number, late: boolean, topupPaymentId: string | null) => {
      const influencerId = influencer();
      const [inv] = await ctx.db
        .insert(schema.invitations)
        .values({ campaignId: campaign.id, influencerId, status: 'COMPLETED', offerNet: amount, lateAddition: late, topupPaymentId })
        .returning();
      const [s] = await ctx.db
        .insert(schema.settlements)
        .values({
          campaignId: campaign.id, invitationId: inv.id, influencerId, brandId: seed.brandId, currency: 'EGP', amount, basis: 'OFFER_ACCEPTED',
          status: 'PAID', payableAt: new Date(), paidAt: new Date(), paidByUserId: adminUserId, paymentReference: 'R', paidAmount: amount,
        })
        .returning();
      return { inv, s };
    };
    const a = await mk(600, false, null);
    const c = await mk(500, true, options.lateTopupId === 'none' ? null : topup.id);
    return { campaign, main, topup, a, c };
  }

  it('refunds each payment\'s unused money at that payment\'s own rate, and not one total at one rate', async () => {
    const { campaign, main } = await closedCampaign();
    const result = await settlementsService.release(ctx.db, campaign.id, 'BRAND_COMPLETED', 0);
    expect(result.kind).toBe('RELEASED');
    if (result.kind !== 'RELEASED') return;
    // main: paid 1,100, consumed 600 + 60 fee = 660, so 440 back. top-up: paid 600, consumed 500 + 100 = 600, so nothing.
    expect(result.row.released).toBe(440);
    expect(result.row.paymentId).toBe(main.id);
    expect(result.row).toMatchObject({ settled: 1100, feePaid: 200, feeOnSettled: 160, feeDifference: 40, unusedBudget: 400, budget: 1500 });
  });

  it('stops and says why when a settlement cannot be matched to one approved payment', async () => {
    const { campaign } = await closedCampaign({ lateTopupId: 'none' });
    const result = await settlementsService.release(ctx.db, campaign.id, 'BRAND_COMPLETED', 0);
    expect(result.kind).toBe('AMBIGUOUS_ATTRIBUTION');
    expect(await ctx.db.select().from(schema.campaignReleases).where(eq(schema.campaignReleases.campaignId, campaign.id))).toHaveLength(0);
  });

  it('returns a voided late row at the top-up\'s rate and a voided main row at the main rate', async () => {
    const { campaign, a, c } = await closedCampaign();
    const late = await ledger.creditReturn(ctx.db, { settlementId: c.s.id, reason: 'void' });
    const main = await ledger.creditReturn(ctx.db, { settlementId: a.s.id, reason: 'void' });
    // 500 + 20% fee = 600; 600 + 10% fee = 660
    expect(late?.amount).toBe(600);
    expect(main?.amount).toBe(660);
    expect((await ledgerRows(campaign.id)).filter((e) => e.kind === 'RETURN')).toHaveLength(2);
  });

  it('refuses a void it cannot attribute rather than returning at the wrong rate', async () => {
    const { c } = await closedCampaign({ lateTopupId: 'none' });
    await expect(ledger.creditReturn(ctx.db, { settlementId: c.s.id, reason: 'void' })).rejects.toMatchObject({
      response: { code: 'PAYMENT_ATTRIBUTION_AMBIGUOUS' },
    });
  });

  it('closes a campaign with one payment exactly as before', async () => {
    const campaign = await newCampaign('ACTIVE');
    await ctx.db.insert(schema.campaignPayments).values({
      campaignId: campaign.id, amount: 1100, budget: 1000, influencerCost: 1000, serviceFee: 100, feeRateBp: 1000,
      currency: 'EGP', receiptKey: 'k', submittedByUserId: ownerUserId, status: 'APPROVED',
    });
    const influencerId = influencer();
    const [inv] = await ctx.db.insert(schema.invitations).values({ campaignId: campaign.id, influencerId, status: 'COMPLETED', offerNet: 600 }).returning();
    await ctx.db.insert(schema.settlements).values({
      campaignId: campaign.id, invitationId: inv.id, influencerId, brandId: seed.brandId, currency: 'EGP', amount: 600, basis: 'OFFER_ACCEPTED',
      status: 'PAID', payableAt: new Date(), paidAt: new Date(), paidByUserId: adminUserId, paymentReference: 'R', paidAmount: 600,
    });
    const result = await settlementsService.release(ctx.db, campaign.id, 'BRAND_COMPLETED', 0);
    expect(result.kind).toBe('RELEASED');
    if (result.kind === 'RELEASED') expect(result.row).toMatchObject({ released: 440, unusedBudget: 400, feeDifference: 40, budget: 1000 });
  });
});

void inArray;
