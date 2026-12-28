import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx, dayFrom } from './helpers.js';
import { schema } from '../src/db/db.js';
import { computePayment } from '../src/modules/campaigns/payments.service.js';
import { SettingsService } from '../src/modules/platform/settings.service.js';
import { NotificationsService } from '../src/modules/notifications/notifications.service.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });
const otherBrand = () => headers(seed.glowOwnerToken, seed.mixedCurrencyBrandId);

const BANK = { bankName: 'بنك مصر', accountName: 'ZMarketeer', iban: 'EG380019000500000000263180002' };

const billing = () => ctx.app.get(SettingsService);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 12);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  await billing().set('billing', { feeRateBp: 1000, bank: { bankName: '', accountName: '', iban: '' } });
});

/** A campaign sitting where a payment can be submitted: through approval, before the receipt. */
async function awaitingPayment(name: string, budget = 50000) {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name, startsOn: dayFrom(1), endsOn: dayFrom(21), budget, landingUrl: 'https://example.com/landing' });
  expect(created.status).toBe(201);
  const id = created.body.id as string;
  const moved = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ status: 'AWAITING_APPROVAL' });
  expect(moved.status).toBe(201);
  // The cost is what the influencers agreed, not the brief's budget, so a campaign that is ready to pay
  // has one agreed invitation behind it. Its offer is the budget these tests pass in, which keeps the
  // arithmetic they assert the same shape it always was.
  const [influencer] = await ctx.db.select({ id: schema.influencers.id }).from(schema.influencers).where(eq(schema.influencers.isVisible, true)).limit(1);
  await ctx.db.insert(schema.invitations).values({ campaignId: id, influencerId: influencer.id, status: 'COMPLETED', offerNet: budget });
  return id;
}

async function campaignStatus(id: string) {
  const [row] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, id));
  return row.status;
}

describe('fee arithmetic', () => {
  it('applies the rate in basis points and rounds to the minor unit', () => {
    expect(computePayment(50000, 1000)).toEqual({ budget: 50000, currency: '', feeRateBp: 1000, feeAmount: 5000, totalDue: 55000 });
    // 333 * 3.33% = 11.0889, which must land on 11 and not on a fraction of a piastre.
    expect(computePayment(333, 333).feeAmount).toBe(11);
    expect(computePayment(333, 333).totalDue).toBe(344);
  });

  it('returns no money at all when the platform has no rate', () => {
    expect(computePayment(50000, null)).toEqual({ budget: 50000, currency: '', feeRateBp: null, feeAmount: null, totalDue: null });
  });

  it('charges nothing on a zero budget', () => {
    expect(computePayment(0, 1000)).toEqual({ budget: 0, currency: '', feeRateBp: 1000, feeAmount: 0, totalDue: 0 });
  });
});

describe('payment summary', () => {
  it('reads the rate from the setting on every request', async () => {
    const id = await awaitingPayment('Fee read');
    const at10 = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/payment`).set(brand());
    expect(at10.status).toBe(200);
    expect(at10.body).toMatchObject({ feeRateBp: 1000, feeAmount: 5000, totalDue: 55000, currency: 'EGP' });

    await billing().set('billing', { feeRateBp: 1500, bank: { ...BANK } });
    const at15 = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/payment`).set(brand());
    expect(at15.body).toMatchObject({ feeRateBp: 1500, feeAmount: 7500, totalDue: 57500 });
  });

  it('keeps quoting the rate stored on a submitted receipt after the setting changes', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: { ...BANK } });
    const id = await awaitingPayment('Quoted at ten');
    await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/quoted.pdf' });

    // The platform raises its rate after the brand has already transferred at the old one.
    await billing().set('billing', { feeRateBp: 1500, bank: { ...BANK } });
    const res = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/payment`).set(brand());
    expect(res.body).toMatchObject({ feeRateBp: 1000, feeAmount: 5000, totalDue: 55000 });
    expect(res.body.payment).toMatchObject({ feeRateBp: 1000, amount: 55000, status: 'SUBMITTED' });
  });

  it('is not payable until a transfer account exists', async () => {
    const id = await awaitingPayment('No bank');
    const res = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/payment`).set(brand());
    expect(res.body.payable).toBe(false);
    expect(res.body.bank).toBeNull();
  });

  it('shows no total when the platform has no fee rate', async () => {
    await billing().set('billing', { feeRateBp: null, bank: { ...BANK } });
    const id = await awaitingPayment('No rate');
    const res = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/payment`).set(brand());
    expect(res.body).toMatchObject({ feeRateBp: null, feeAmount: null, totalDue: null, payable: false });
  });

  it('does not show another brand what a campaign costs', async () => {
    const id = await awaitingPayment('Other brand');
    const res = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/payment`).set(otherBrand());
    expect(res.status).toBe(404);
  });
});

describe('submitting a receipt', () => {
  it('refuses while the transfer account is empty, and leaves the campaign where it was', async () => {
    const id = await awaitingPayment('Unconfigured bank');
    const res = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/x.pdf' });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('transfer account');
    expect(await campaignStatus(id)).toBe('AWAITING_APPROVAL');
  });

  it('refuses while the platform has no fee rate', async () => {
    await billing().set('billing', { feeRateBp: null, bank: { ...BANK } });
    const id = await awaitingPayment('Unconfigured rate');
    const res = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/x.pdf' });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('amount');
    expect(await campaignStatus(id)).toBe('AWAITING_APPROVAL');
  });

  it('refuses a receipt with no key', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: { ...BANK } });
    const id = await awaitingPayment('No receipt');
    const res = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({});
    expect(res.status).toBe(400);
  });

  it('stores the amount and the applied rate, and moves the campaign to paid awaiting verification', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: { ...BANK } });
    const id = await awaitingPayment('Paid campaign');
    const res = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/one.pdf', reference: 'TRX-991' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ amount: 55000, currency: 'EGP', feeRateBp: 1000, status: 'SUBMITTED', reference: 'TRX-991' });
    // Paid, and deliberately not running: the one approval comes after the platform has checked the
    // transfer landed.
    expect(await campaignStatus(id)).toBe('PAID_AWAITING_VERIFICATION');

    const summary = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/payment`).set(brand());
    expect(summary.body.payment).toMatchObject({ amount: 55000, status: 'SUBMITTED' });
  });

  it('keeps the applied rate after the setting changes', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: { ...BANK } });
    const id = await awaitingPayment('Rate drift');
    const submitted = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/two.pdf' });
    expect(submitted.body.feeRateBp).toBe(1000);

    await billing().set('billing', { feeRateBp: 2000, bank: { ...BANK } });
    const [row] = await ctx.db.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.campaignId, id));
    // The row is what the brand was quoted. The new rate applies to the next campaign, not this one.
    expect(row.feeRateBp).toBe(1000);
    expect(row.amount).toBe(55000);
  });

  it('refuses a receipt for a campaign that is still a draft', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: { ...BANK } });
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'Draft receipt', startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 20000, landingUrl: 'https://example.com/landing' });
    const res = await request(ctx.http()).post(`/v1/brand/campaigns/${created.body.id}/payment`).set(brand()).send({ receiptKey: 'receipts/three.pdf' });
    expect(res.status).toBe(409);
  });
});

describe('reviewing a receipt', () => {
  async function submitted(name: string) {
    await billing().set('billing', { feeRateBp: 1000, bank: { ...BANK } });
    const id = await awaitingPayment(name);
    const res = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/review.pdf' });
    expect(res.status).toBe(201);
    return { campaignId: id, paymentId: res.body.id as string };
  }

  /** The check that the transfer landed, which the approval refuses without. */
  const verify = (paymentId: string) => request(ctx.http()).post(`/v1/admin/payments/${paymentId}/verify`).set(admin());

  it('lists the queue newest first and filters by status', async () => {
    const { paymentId } = await submitted('Queue');
    const queue = await request(ctx.http()).get('/v1/admin/payments?status=SUBMITTED').set(admin());
    expect(queue.status).toBe(200);
    expect(queue.body.items.some((row: { id: string }) => row.id === paymentId)).toBe(true);
    expect(queue.body.items.every((row: { status: string }) => row.status === 'SUBMITTED')).toBe(true);
    // The count is the queue's own, not the rows drawn: it follows the tab's filter.
    expect(queue.body.total).toBe(queue.body.items.length);
    expect(queue.body.limit).toBe(200);
    const empty = await request(ctx.http()).get('/v1/admin/payments?status=REJECTED').set(admin());
    expect(empty.body.items.some((row: { id: string }) => row.id === paymentId)).toBe(false);
    expect(empty.body.total).toBe(0);
  });

  it('answers one transfer with the campaign it pays for, in the answer itself', async () => {
    const { campaignId, paymentId } = await submitted('Detail');
    const res = await request(ctx.http()).get(`/v1/admin/payments/${paymentId}`).set(admin());
    expect(res.status).toBe(200);
    // The four facts an admin decides on travel with the row: amount, currency, status and campaign.
    expect(res.body).toMatchObject({
      id: paymentId,
      campaignId,
      status: 'SUBMITTED',
      campaignStatus: 'PAID_AWAITING_VERIFICATION',
      currency: expect.stringMatching(/^[A-Z]{3}$/),
      campaignCurrency: expect.stringMatching(/^[A-Z]{3}$/),
      amount: expect.any(Number),
      budget: expect.any(Number),
      organizationId: expect.any(String),
      organizationName: expect.any(String),
      brandName: expect.any(String),
    });
    // The fee is the difference the row stores, not a recomputation from today's rate.
    expect(res.body.feeAmount).toBe(res.body.amount - res.body.budget);
    expect(res.body.submittedBy).toMatchObject({ id: expect.any(String) });
    expect(res.body.reviewedBy).toBeNull();

    // Nothing is invented for a payment that does not exist.
    const missing = await request(ctx.http()).get('/v1/admin/payments/00000000-0000-4000-8000-000000000000').set(admin());
    expect(missing.status).toBe(404);
    const notAnId = await request(ctx.http()).get('/v1/admin/payments/nope').set(admin());
    expect(notAnId.status).toBe(400);
  });

  it('activates the campaign on approval, in the same write', async () => {
    const { campaignId, paymentId } = await submitted('Approved');
    expect((await verify(paymentId)).status).toBe(201);
    const res = await request(ctx.http()).post(`/v1/admin/payments/${paymentId}/approve`).set(admin()).send({ note: 'وصل التحويل' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: 'APPROVED', reviewNote: 'وصل التحويل' });
    expect(await campaignStatus(campaignId)).toBe('ACTIVE');
  });

  it('refuses to approve a transfer nobody has checked landed', async () => {
    const { campaignId, paymentId } = await submitted('Unverified');
    const res = await request(ctx.http()).post(`/v1/admin/payments/${paymentId}/approve`).set(admin()).send({ note: 'تمام' });
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/verified/);
    // Refused, and the campaign did not move: an approval that fails must not leave it running.
    expect(await campaignStatus(campaignId)).toBe('PAID_AWAITING_VERIFICATION');
    const [row] = await ctx.db.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.id, paymentId));
    expect(row.status).toBe('SUBMITTED');
    expect(row.verifiedByUserId).toBeNull();
    expect(row.verifiedAt).toBeNull();
  });

  it('records who verified the transfer and when, and repeating the check is the same record', async () => {
    const { paymentId } = await submitted('Verified twice');
    const first = await verify(paymentId);
    expect(first.status).toBe(201);
    expect(first.body.verifiedAt).not.toBeNull();
    const [row] = await ctx.db.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.id, paymentId));
    expect(row.verifiedByUserId).toBeTruthy();
    const second = await verify(paymentId);
    expect(second.status).toBe(201);
    expect(second.body.verifiedAt).toBe(first.body.verifiedAt);
  });

  it('still rejects a transfer without a verification, and the cost stays owed', async () => {
    const { campaignId, paymentId } = await submitted('Rejected unverified');
    const res = await request(ctx.http()).post(`/v1/admin/payments/${paymentId}/reject`).set(admin()).send({ note: 'مش وصل' });
    expect(res.status).toBe(201);
    // Rejected, and back to awaiting payment: the cost is final and still owed, so the brand pays again
    // rather than starting over from a draft with its invitations gone.
    expect(await campaignStatus(campaignId)).toBe('AWAITING_PAYMENT');
  });

  it('returns the campaign to awaiting payment on rejection', async () => {
    const { campaignId, paymentId } = await submitted('Rejected');
    const res = await request(ctx.http()).post(`/v1/admin/payments/${paymentId}/reject`).set(admin()).send({ note: 'المبلغ ناقص' });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('REJECTED');
    expect(await campaignStatus(campaignId)).toBe('AWAITING_PAYMENT');
  });

  it('refuses to review the same receipt twice', async () => {
    const { paymentId } = await submitted('Twice');
    await verify(paymentId);
    expect((await request(ctx.http()).post(`/v1/admin/payments/${paymentId}/approve`).set(admin()).send({})).status).toBe(201);
    const again = await request(ctx.http()).post(`/v1/admin/payments/${paymentId}/approve`).set(admin()).send({});
    expect(again.status).toBe(409);
    const flip = await request(ctx.http()).post(`/v1/admin/payments/${paymentId}/reject`).set(admin()).send({});
    expect(flip.status).toBe(409);
  });

  it('refuses an unknown receipt', async () => {
    const res = await request(ctx.http()).post('/v1/admin/payments/00000000-0000-4000-8000-000000000000/approve').set(admin()).send({});
    expect(res.status).toBe(404);
  });

  it('shows the fee and the campaign state on the queue row', async () => {
    const { paymentId, campaignId } = await submitted('Queue fee');
    const queue = await request(ctx.http()).get('/v1/admin/payments?status=SUBMITTED').set(admin());
    const row = queue.body.items.find((r: { id: string }) => r.id === paymentId);
    // 50,000 budget plus a 10% fee is the 55,000 the brand transferred.
    expect(row).toMatchObject({ amount: 55000, budget: 50000, feeAmount: 5000, feeRateBp: 1000, campaignStatus: 'PAID_AWAITING_VERIFICATION' });
    expect(row.campaignId).toBe(campaignId);
  });

  it('carries the receipt key so the queue can offer the receipt', async () => {
    const { paymentId } = await submitted('Queue receipt');
    const queue = await request(ctx.http()).get('/v1/admin/payments?status=SUBMITTED').set(admin());
    const row = queue.body.items.find((r: { id: string }) => r.id === paymentId);
    expect(row.receiptKey).toBe('receipts/review.pdf');
  });

  it('records where the money landed, so an admin knows which transfer to look for', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: { ...BANK } });
    const instapay = await awaitingPayment('Method instapay');
    const filed = await request(ctx.http())
      .post(`/v1/brand/campaigns/${instapay}/payment`)
      .set(brand())
      .send({ receiptKey: 'receipts/instapay.pdf', method: 'INSTAPAY', instapayAddress: 'brand@instapay' });
    expect(filed.status).toBe(201);
    const [row] = await ctx.db.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.campaignId, instapay));
    expect(row.fundingSource).toBe('INSTAPAY');

    // A client that only ever had a bank transfer sends no method, and the row still says which one it was.
    const plain = await awaitingPayment('Method default');
    await request(ctx.http()).post(`/v1/brand/campaigns/${plain}/payment`).set(brand()).send({ receiptKey: 'receipts/plain.pdf' });
    const [fallback] = await ctx.db.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.campaignId, plain));
    expect(fallback.fundingSource).toBe('TRANSFER');

    // The wallet balance pays without a receipt, so it cannot be filed through the receipt door: a row here
    // would say money arrived from outside when nothing did.
    const wallet = await awaitingPayment('Method balance refused');
    const refused = await request(ctx.http())
      .post(`/v1/brand/campaigns/${wallet}/payment`)
      .set(brand())
      .send({ receiptKey: 'receipts/balance.pdf', method: 'BALANCE' });
    expect(refused.status).toBe(400);
  });

  it('refuses an InstaPay or wallet transfer that cannot be matched to a statement', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: { ...BANK } });

    // The address is what an admin finds the transfer by, so a method without it is a receipt nobody can check.
    const bare = await awaitingPayment('Method instapay no address');
    const refused = await request(ctx.http())
      .post(`/v1/brand/campaigns/${bare}/payment`)
      .set(brand())
      .send({ receiptKey: 'receipts/instapay-bare.pdf', method: 'INSTAPAY' });
    expect(refused.status).toBe(400);

    const full = await awaitingPayment('Method instapay address');
    const filed = await request(ctx.http())
      .post(`/v1/brand/campaigns/${full}/payment`)
      .set(brand())
      .send({ receiptKey: 'receipts/instapay-full.pdf', method: 'INSTAPAY', instapayAddress: 'ahmed@instapay' });
    expect(filed.status).toBe(201);
    const [instapay] = await ctx.db.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.campaignId, full));
    expect(instapay.instapayAddress).toBe('ahmed@instapay');
    expect(instapay.walletProvider).toBeNull();
    // The admin is the person who has to find it, so the address travels in the answer they read.
    const seen = await request(ctx.http()).get(`/v1/admin/payments/${filed.body.id}`).set(admin());
    expect(seen.status).toBe(200);
    expect(seen.body.instapayAddress).toBe('ahmed@instapay');
    expect(seen.body.fundingSource).toBe('INSTAPAY');

    // A wallet needs both the provider and the number; either alone leaves the row unmatchable.
    const walletHalf = await awaitingPayment('Method wallet half');
    const half = await request(ctx.http())
      .post(`/v1/brand/campaigns/${walletHalf}/payment`)
      .set(brand())
      .send({ receiptKey: 'receipts/wallet-half.pdf', method: 'DIGITAL_WALLET', walletProvider: 'VODAFONE_CASH' });
    expect(half.status).toBe(400);

    const walletFull = await awaitingPayment('Method wallet full');
    const ok = await request(ctx.http())
      .post(`/v1/brand/campaigns/${walletFull}/payment`)
      .set(brand())
      .send({ receiptKey: 'receipts/wallet-full.pdf', method: 'DIGITAL_WALLET', walletProvider: 'VODAFONE_CASH', walletPhone: '01012345678' });
    expect(ok.status).toBe(201);
    const [wallet] = await ctx.db.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.campaignId, walletFull));
    expect(wallet.walletProvider).toBe('VODAFONE_CASH');
    expect(wallet.walletPhone).toBe('01012345678');
    expect(wallet.instapayAddress).toBeNull();
  });

  it('takes each method on its own destination, not on the bank account every method used to need', async () => {
    // The console can hold an InstaPay address and a wallet number while the bank block is empty. That is a
    // platform that can receive money, and it used to answer every receipt with "the transfer account is not
    // configured yet", because the bank account was treated as the only destination.
    await billing().set('billing', {
      feeRateBp: 1000,
      bank: { bankName: '', accountName: '', iban: '' },
      instapay: 'zmarketeer@instapay',
      wallets: [{ provider: 'VODAFONE_CASH', number: '01002458890' }],
    });

    const campaign = await awaitingPayment('Only InstaPay and a wallet');
    const summary = await request(ctx.http()).get(`/v1/brand/campaigns/${campaign}/payment`).set(brand());
    expect(summary.status).toBe(200);
    expect(summary.body.bank).toBeNull();
    expect(summary.body.instapay).toBe('zmarketeer@instapay');
    expect(summary.body.wallets).toEqual([{ provider: 'VODAFONE_CASH', number: '01002458890' }]);
    expect(summary.body.methodsAvailable).toEqual(['INSTAPAY', 'DIGITAL_WALLET', 'WALLET_BALANCE']);
    // Payable means a receipt can be submitted, and one can: the destination exists for the method she picks.
    expect(summary.body.payable).toBe(true);
    expect(summary.body.payableByBalance).toBe(true);

    // The bank transfer is the one method still refused, and it is refused for its own reason rather than
    // on behalf of the other two.
    const transfer = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaign}/payment`)
      .set(brand())
      .send({ receiptKey: 'receipts/no-bank.pdf', method: 'TRANSFER' });
    expect(transfer.status).toBe(400);
    expect(transfer.body.code).toBe('PAYMENT_DESTINATION_NOT_CONFIGURED');

    const instapay = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaign}/payment`)
      .set(brand())
      .send({ receiptKey: 'receipts/instapay-only.pdf', method: 'INSTAPAY', instapayAddress: 'brand@instapay' });
    expect(instapay.status).toBe(201);
    const [row] = await ctx.db.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.campaignId, campaign));
    expect(row.fundingSource).toBe('INSTAPAY');
    expect(row.instapayAddress).toBe('brand@instapay');
  });

  it('keeps the balance payable when no destination is configured, and says so instead of offering a form', async () => {
    // Every destination empty: the receipt form cannot be offered, but the wallet balance is money the brand
    // already holds on the platform, and an empty console field must not lock it.
    const campaign = await awaitingPayment('No destinations at all');
    const summary = await request(ctx.http()).get(`/v1/brand/campaigns/${campaign}/payment`).set(brand());
    expect(summary.body.methodsAvailable).toEqual(['WALLET_BALANCE']);
    expect(summary.body.payable).toBe(false);
    expect(summary.body.payableByBalance).toBe(true);

    // The one method the API refuses with nothing configured is the bank transfer, because a transfer has to be
    // addressed to an account the platform publishes. An InstaPay or wallet receipt carries its own sender fact
    // and is the brand's claim about money already sent, so it stays fileable - the screen is what withholds the
    // form, and `payable` above is that answer.
    const transfer = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaign}/payment`)
      .set(brand())
      .send({ receiptKey: 'receipts/no-destination.pdf', method: 'TRANSFER' });
    expect(transfer.status).toBe(400);
    expect(transfer.body.code).toBe('PAYMENT_DESTINATION_NOT_CONFIGURED');

    // A draft is not payable by any method, balance included: the balance answer obeys the same bill rule.
    // The campaign is moved to DRAFT in place rather than created fresh, so this reads one state and not a
    // second create: the rule under test is the summary's, and a create would put another thing in the way.
    await ctx.db.update(schema.campaigns).set({ status: 'DRAFT' }).where(eq(schema.campaigns.id, campaign));
    const draftSummary = await request(ctx.http()).get(`/v1/brand/campaigns/${campaign}/payment`).set(brand());
    expect(draftSummary.status).toBe(200);
    expect(draftSummary.body.payableByBalance).toBe(false);
  });

  it('takes a receipt for a campaign an operator forced live, and still refuses one with no bill', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: { ...BANK } });

    // A campaign forced from draft straight to ACTIVE carries a bill the moment it exists. Refusing its
    // receipt is money the platform cannot collect for work that is already happening.
    const live = await awaitingPayment('Forced live with a bill');
    await ctx.db.update(schema.campaigns).set({ status: 'ACTIVE' }).where(eq(schema.campaigns.id, live));
    const summary = await request(ctx.http()).get(`/v1/brand/campaigns/${live}/payment`).set(brand());
    expect(summary.body.payable).toBe(true);
    const filed = await request(ctx.http()).post(`/v1/brand/campaigns/${live}/payment`).set(brand()).send({ receiptKey: 'receipts/live.pdf' });
    expect(filed.status).toBe(201);
    const [row] = await ctx.db.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.campaignId, live));
    expect(row.status).toBe('SUBMITTED');
    const [campaign] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, live));
    expect(campaign.status).toBe('PAID_AWAITING_VERIFICATION');

    // The same state with nothing owed still refuses: the permission is "a bill can be paid", not "a live
    // campaign takes receipts".
    const gift = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'Forced live gift', startsOn: dayFrom(1), endsOn: dayFrom(21), compensation: 'GIFT', landingUrl: 'https://example.com/gift' });
    expect(gift.status).toBe(201);
    await ctx.db.update(schema.campaigns).set({ status: 'ACTIVE' }).where(eq(schema.campaigns.id, gift.body.id));
    const refused = await request(ctx.http()).post(`/v1/brand/campaigns/${gift.body.id}/payment`).set(brand()).send({ receiptKey: 'receipts/none.pdf' });
    expect(refused.status).toBeGreaterThanOrEqual(400);
  });

  it('takes a receipt for a finished or canceled campaign that still owes money', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: { ...BANK } });

    // A campaign that has finished has not thereby paid: the bill stands until a receipt does. The panel
    // used to go silent on these two states, which hid the one campaign most in need of settling.
    for (const status of ['COMPLETED', 'CANCELED'] as const) {
      const id = await awaitingPayment(`Bill on a ${status.toLowerCase()} campaign`);
      await ctx.db.update(schema.campaigns).set({ status }).where(eq(schema.campaigns.id, id));

      const summary = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/payment`).set(brand());
      expect(summary.body.payable).toBe(true);
      expect(summary.body.totalDue).toBeGreaterThan(0);

      const filed = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: `receipts/${status}.pdf` });
      expect(filed.status).toBe(201);
      const [row] = await ctx.db.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.campaignId, id));
      expect(row.status).toBe('SUBMITTED');
    }
  });

  it('refuses to take money for a draft, however large its bill', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: { ...BANK } });
    const id = await awaitingPayment('Draft with a bill');
    await ctx.db.update(schema.campaigns).set({ status: 'DRAFT' }).where(eq(schema.campaigns.id, id));

    // You cannot pay for a campaign you have not submitted: the bill is real and the answer is still no.
    const summary = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/payment`).set(brand());
    expect(summary.body.totalDue).toBeGreaterThan(0);
    expect(summary.body.payable).toBe(false);

    const refused = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/draft.pdf' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('CAMPAIGN_NOT_SUBMITTED');
    expect(await ctx.db.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.campaignId, id))).toEqual([]);
  });

  it('stops offering the form once a receipt stands, in a finished state too', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: { ...BANK } });
    const id = await awaitingPayment('Finished and already filed');
    await ctx.db.update(schema.campaigns).set({ status: 'COMPLETED' }).where(eq(schema.campaigns.id, id));
    await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/done.pdf' }).expect(201);

    const summary = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/payment`).set(brand());
    // The bill rule is about the receipt, not the state: a second transfer is never offered.
    expect(summary.body.payable).toBe(false);
    const second = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/done-2.pdf' });
    expect(second.status).toBe(409);
  });

  it('signs a link to the receipt, and refuses an unknown payment', async () => {
    const { paymentId } = await submitted('Receipt link');
    const res = await request(ctx.http()).get(`/v1/admin/payments/${paymentId}/receipt`).set(admin());
    expect(res.status).toBe(200);
    expect(res.body.url).toContain('receipts/review.pdf');
    expect(res.body.expiresAt === null || typeof res.body.expiresAt === 'number').toBe(true);

    const missing = await request(ctx.http()).get('/v1/admin/payments/00000000-0000-4000-8000-000000000000/receipt').set(admin());
    expect(missing.status).toBe(404);
  });

  it('keeps the receipt link away from brands', async () => {
    const { paymentId } = await submitted('Receipt link guard');
    const res = await request(ctx.http()).get(`/v1/admin/payments/${paymentId}/receipt`).set(brand());
    expect(res.status).toBe(403);
  });

  it('keeps the queue away from brands', async () => {
    const res = await request(ctx.http()).get('/v1/admin/payments').set(brand());
    expect(res.status).toBe(403);
  });
});

describe('deciding a submitted campaign', () => {
  it('keeps the reason a rejection gave, and shows it to the brand', async () => {
    const id = await awaitingPayment('Rejected with a reason');
    const rejected = await request(ctx.http())
      .post(`/v1/admin/campaigns/${id}/reject`)
      .set(admin())
      .send({ note: 'الوصف لا يذكر المنتج المطلوب' });
    expect(rejected.status).toBe(201);
    expect(rejected.body.status).toBe('DRAFT');

    const [row] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, id));
    expect(row.decisionReason).toBe('الوصف لا يذكر المنتج المطلوب');

    // The brand reads the same sentence on its own campaign, not only the platform in the database.
    const detail = await request(ctx.http()).get(`/v1/brand/campaigns/${id}`).set(brand());
    expect(detail.status).toBe(200);
    expect(detail.body.decisionReason).toBe('الوصف لا يذكر المنتج المطلوب');

    // And the platform keeps its own record of having said it.
    // A campaign writes a create row and a decision row, and both can land in the same millisecond, so
    // the read names the decision rather than trusting an order between them.
    const [audit] = await ctx.db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.subjectId, id), eq(schema.auditEvents.action, 'CAMPAIGN_REJECTED')));
    expect(audit.action).toBe('CAMPAIGN_REJECTED');
    expect((audit.metadata as { note?: string }).note).toBe('الوصف لا يذكر المنتج المطلوب');
  });

  it('clears an old reason when the campaign is later approved', async () => {
    const id = await awaitingPayment('Rejected then approved');
    await request(ctx.http()).post(`/v1/admin/campaigns/${id}/reject`).set(admin()).send({ note: 'الميزانية غير واضحة' });
    await request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ status: 'AWAITING_APPROVAL' });
    const approved = await request(ctx.http()).post(`/v1/admin/campaigns/${id}/approve`).set(admin()).send({});
    expect(approved.status).toBe(201);
    // Approving a campaign submitted under the old order sends its invitations: in the settled order the
    // brand's own submit is what releases them, and this review no longer exists.
    expect(approved.body.status).toBe('COLLECTING_RESPONSES');

    const [row] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, id));
    expect(row.decisionReason).toBeNull();
  });
});

describe('a rejection without a reason', () => {
  it('is refused, because the brand has nothing to read', async () => {
    const id = await awaitingPayment('Rejected with no note');
    const refused = await request(ctx.http()).post(`/v1/admin/campaigns/${id}/reject`).set(admin()).send({});
    expect(refused.status).toBe(400);
    // And the campaign has not moved: a refused decision decides nothing.
    const [row] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, id));
    expect(row.status).toBe('AWAITING_APPROVAL');
    expect(row.decisionReason).toBeNull();
  });
});

describe('the admin campaign list', () => {
  it('carries the reason a campaign was sent back, so the reviewer reads what they wrote', async () => {
    const id = await awaitingPayment('Listed with a reason');
    await request(ctx.http()).post(`/v1/admin/campaigns/${id}/reject`).set(admin()).send({ note: 'الفيديو المطلوب غير محدد' });
    const list = await request(ctx.http()).get('/v1/admin/campaigns?page=1&pageSize=50').set(admin());
    expect(list.status).toBe(200);
    const row = (list.body.items as { id: string; decisionReason: string | null }[]).find((item) => item.id === id);
    expect(row?.decisionReason).toBe('الفيديو المطلوب غير محدد');
  });
});

describe('the cost a brand pays for', () => {
  it('is the agreed prices plus the fee on that cost, never the brief budget', async () => {
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'حملة تكلفة', startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 900000, landingUrl: 'https://example.com/landing' });
    const id = created.body.id as string;
    const influencers = await ctx.db.select({ id: schema.influencers.id }).from(schema.influencers).where(eq(schema.influencers.isVisible, true)).limit(3);
    await ctx.db.insert(schema.invitations).values([
      { campaignId: id, influencerId: influencers[0].id, status: 'COMPLETED', offerNet: 8000 },
      { campaignId: id, influencerId: influencers[1].id, status: 'COMPLETED', offerNet: 8000, proposedNet: 9500, priceApprovedAt: new Date() },
      // Never answered, and its window has passed: the pay action opens on the expiry even though one
      // invitation ended without an answer.
      { campaignId: id, influencerId: influencers[2].id, status: 'PENDING', offerNet: 8000, expiresAt: new Date(Date.now() - 60_000) },
    ]);
    await request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ status: 'AWAITING_APPROVAL' });

    const cost = await request(ctx.http()).get(`/v1/admin/campaigns/${id}/cost`).set(admin());
    expect(cost.status).toBe(200);
    // 8,000 accepted plus 9,500 approved. The waiting invitation is not an amount owed.
    expect(cost.body).toMatchObject({ agreedInvitations: 2, pendingInvitations: 1, influencerCost: 17500, budget: 900000 });

    await billing().set('billing', { feeRateBp: 1000, bank: BANK });
    const paid = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/cost.pdf' });
    expect(paid.status).toBe(201);
    // 17,500 of agreed cost, 1,750 of fee on that cost - not 90,000 of budget - and no VAT yet.
    expect(paid.body).toMatchObject({ influencerCost: 17500, serviceFee: 1750, vatAmount: null, amount: 19250 });
  });

  it('refuses a payment before anyone has agreed a price', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: BANK });
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'حملة بلا اتفاق', startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 50000, landingUrl: 'https://example.com/landing' });
    const refused = await request(ctx.http()).post(`/v1/brand/campaigns/${created.body.id}/payment`).set(brand()).send({ receiptKey: 'receipts/none.pdf' });
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain('nothing to pay');
  });
});

describe('the admin cost read', () => {
  const setEgRates = (feeRateBp: number | null, vat: { taxRateBp: number | null; vatEnabled: boolean }) =>
    ctx.db
      .update(schema.countries)
      .set({ feeRateBp, taxRateBp: vat.taxRateBp, vatEnabled: vat.vatEnabled })
      .where(eq(schema.countries.code, 'EG'));

  beforeEach(async () => {
    await setEgRates(null, { taxRateBp: null, vatEnabled: false });
  });

  it('quotes the breakdown from the rows, with the global fee and no VAT', async () => {
    const id = await awaitingPayment('Cost read', 50000);
    const res = await request(ctx.http()).get(`/v1/admin/campaigns/${id}/cost`).set(admin());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      campaignId: id,
      currency: 'EGP',
      influencerCost: 50000,
      feeRateBp: 1000,
      feeRateSource: 'global',
      feeAmount: 5000,
      vatRateBp: null,
      vatAmount: null,
      totalDue: 55000,
      source: 'provisional',
      paymentId: null,
    });
  });

  it("takes the country's own fee and VAT, and charges VAT on the fee too", async () => {
    await setEgRates(500, { taxRateBp: 1400, vatEnabled: true });
    const id = await awaitingPayment('Cost read country', 10000);
    const res = await request(ctx.http()).get(`/v1/admin/campaigns/${id}/cost`).set(admin());
    expect(res.body).toMatchObject({
      influencerCost: 10000,
      feeRateBp: 500,
      feeRateSource: 'country',
      feeAmount: 500,
      vatRateBp: 1400,
      // 14% of (10,000 + 500), because the fee is part of the base.
      vatAmount: 1470,
      totalDue: 11970,
    });
  });

  it('reports the figures stored on the receipt once one exists, not today’s rates', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: { ...BANK } });
    const id = await awaitingPayment('Cost read paid', 50000);
    const paid = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/cost-read.pdf' });
    expect(paid.status).toBe(201);

    // The country's rate moves after the brand paid. The card must still show what was charged.
    await setEgRates(500, { taxRateBp: 1400, vatEnabled: true });
    const res = await request(ctx.http()).get(`/v1/admin/campaigns/${id}/cost`).set(admin());
    expect(res.body).toMatchObject({
      influencerCost: 50000,
      feeRateBp: 1000,
      feeRateSource: 'stored',
      feeAmount: 5000,
      totalDue: 55000,
      source: 'payment',
      paymentId: paid.body.id,
    });
  });

  it('carries the lines the total is made of, and the total is their sum', async () => {
    const id = await awaitingPayment('Cost read lines', 50000);
    // A second agreement, a counter-offer the brand approved, so the list has both bases in it. Someone
    // who is not already on the campaign: one invitation per influencer per campaign.
    const onCampaign = await ctx.db
      .select({ influencerId: schema.invitations.influencerId })
      .from(schema.invitations)
      .where(eq(schema.invitations.campaignId, id));
    const taken = new Set(onCampaign.map((row) => row.influencerId));
    const free = await ctx.db
      .select({ id: schema.influencers.id })
      .from(schema.influencers)
      .where(eq(schema.influencers.isVisible, true));
    const other = free.find((row) => !taken.has(row.id))!;
    await ctx.db.insert(schema.invitations).values({
      campaignId: id,
      influencerId: other.id,
      status: 'COMPLETED',
      offerNet: 4000,
      proposedNet: 6000,
      priceApprovedAt: new Date(),
    });
    const res = await request(ctx.http()).get(`/v1/admin/campaigns/${id}/cost`).set(admin());
    expect(res.status).toBe(200);
    const lines = res.body.lines as { amount: number; basis: string; influencerId: string }[];
    expect(lines).toHaveLength(2);
    // Largest first, so a line that does not belong stands out at the top.
    expect(lines[0].amount).toBe(50000);
    expect(lines.map((l) => l.basis).sort()).toEqual(['COUNTER_APPROVED', 'OFFER_ACCEPTED']);
    expect(lines.reduce((total, line) => total + line.amount, 0)).toBe(56000);
    expect(res.body.influencerCost).toBe(56000);
    expect(res.body.linesTotal).toBe(56000);
    expect(res.body.agreedInvitations).toBe(2);
  });

  it('leaves a declined invitation out of the lines and the total alike', async () => {
    const id = await awaitingPayment('Cost read declined', 50000);
    const onCampaign = await ctx.db
      .select({ influencerId: schema.invitations.influencerId })
      .from(schema.invitations)
      .where(eq(schema.invitations.campaignId, id));
    const taken = new Set(onCampaign.map((row) => row.influencerId));
    const free = await ctx.db
      .select({ id: schema.influencers.id })
      .from(schema.influencers)
      .where(eq(schema.influencers.isVisible, true));
    const third = free.find((row) => !taken.has(row.id))!;
    await ctx.db.insert(schema.invitations).values({ campaignId: id, influencerId: third.id, status: 'DECLINED', offerNet: 9000 });
    const res = await request(ctx.http()).get(`/v1/admin/campaigns/${id}/cost`).set(admin());
    expect(res.body.lines).toHaveLength(1);
    expect(res.body.influencerCost).toBe(50000);
    expect(res.body.linesTotal).toBe(50000);
  });

  it('is closed to a brand session', async () => {
    const id = await awaitingPayment('Cost read brand');
    const res = await request(ctx.http()).get(`/v1/admin/campaigns/${id}/cost`).set(brand());
    expect(res.status).toBe(403);
  });
});

describe('the pay window', () => {
  it('refuses payment while an invitation is still open, and names when the window ends', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: { ...BANK } });
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'لسه مفتوحة', startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 50000, landingUrl: 'https://example.com/landing' });
    const id = created.body.id as string;
    await request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ status: 'COLLECTING_RESPONSES' });
    const later = new Date(Date.now() + 86_400_000);
    const influencers = await ctx.db.select({ id: schema.influencers.id }).from(schema.influencers).where(eq(schema.influencers.isVisible, true)).limit(2);
    await ctx.db.insert(schema.invitations).values([
      { campaignId: id, influencerId: influencers[0].id, status: 'COMPLETED', offerNet: 50000 },
      { campaignId: id, influencerId: influencers[1].id, status: 'PENDING', offerNet: 50000, expiresAt: later },
    ]);

    const refused = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/early.pdf' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('INVITATIONS_STILL_OPEN');
    expect(refused.body.unanswered).toBe(1);

    // The same invitation, once its expiry has passed, opens the window.
    await ctx.db.update(schema.invitations).set({ expiresAt: new Date(Date.now() - 60_000) }).where(eq(schema.invitations.campaignId, id));
    const allowed = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/after.pdf' });
    expect(allowed.status).toBe(201);
  });

  it('closes the responses on payment, so a later answer cannot change the cost', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: { ...BANK } });
    const id = await awaitingPayment('يقفل الردود', 50000);
    const [, other] = await ctx.db.select({ id: schema.influencers.id }).from(schema.influencers).where(eq(schema.influencers.isVisible, true)).limit(2);
    await ctx.db.insert(schema.invitations).values({ campaignId: id, influencerId: other.id, status: 'PENDING', offerNet: 9999, expiresAt: new Date(Date.now() - 60_000) });
    const paid = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/close.pdf' });
    expect(paid.status).toBe(201);
    expect(paid.body.amount).toBe(55000);
    const rows = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.campaignId, id));
    expect(rows.filter((row) => row.status === 'PENDING')).toHaveLength(0);

    // The press closed somebody's invitation, so it is recorded - one event per invitation it moved, with the
    // state it came from, who was waiting, and the amount that was on the table.
    const expiring = rows.find((row) => row.influencerId === other.id);
    const events = await ctx.db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.subjectKind, 'INVITATION'), eq(schema.auditEvents.subjectId, expiring!.id)));
    const expiry = events.find((event) => event.action === 'INVITATION_EXPIRED');
    expect(expiry).toMatchObject({
      scope: 'BRAND',
      actorKind: 'USER',
      fromValue: { status: 'PENDING' },
      toValue: { status: 'EXPIRED' },
    });
    expect(expiry!.metadata).toMatchObject({
      campaignId: id,
      influencerId: other.id,
      amount: 9_999,
      currency: 'EGP',
      reason: 'CAMPAIGN_PAID',
    });
  });
});

describe('the pay action opening early', () => {
  it('opens before the expiry once every invitation has answered', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: { ...BANK } });
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'اتفقوا كلهم', startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 50000, landingUrl: 'https://example.com/landing' });
    const id = created.body.id as string;
    await request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ status: 'COLLECTING_RESPONSES' });
    const influencers = await ctx.db.select({ id: schema.influencers.id }).from(schema.influencers).where(eq(schema.influencers.isVisible, true)).limit(2);
    const later = new Date(Date.now() + 86_400_000);
    await ctx.db.insert(schema.invitations).values([
      { campaignId: id, influencerId: influencers[0].id, status: 'COMPLETED', offerNet: 10000, expiresAt: later },
      { campaignId: id, influencerId: influencers[1].id, status: 'DECLINED', offerNet: 10000, expiresAt: later },
    ]);
    // Every invitation has a final response, so nothing can change the cost and the window is open even
    // though the expiry has not passed.
    const paid = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/early-open.pdf' });
    expect(paid.status).toBe(201);
    expect(paid.body).toMatchObject({ influencerCost: 10000, serviceFee: 1000, amount: 11000 });
  });
});

describe('the summary and the record', () => {
  it('show and store the same total, VAT included', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: { ...BANK } });
    await ctx.db
      .update(schema.countries)
      .set({ feeRateBp: null, taxRateBp: 1400, vatEnabled: true })
      .where(eq(schema.countries.code, 'EG'));
    const id = await awaitingPayment('Same number twice', 50000);

    const summary = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/payment`).set(brand());
    expect(summary.status).toBe(200);
    // 50,000 cost, 5,000 fee, VAT on both at 14%: the screen must carry every line the record does.
    expect(summary.body).toMatchObject({ influencerCost: 50000, feeAmount: 5000, vatAmount: 7700, totalDue: 62700 });

    const paid = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/same.pdf' });
    expect(paid.status).toBe(201);
    expect(paid.body.amount).toBe(summary.body.totalDue);
    const [row] = await ctx.db.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.campaignId, id));
    expect(row.amount).toBe(summary.body.totalDue);
    expect(row.influencerCost).toBe(summary.body.influencerCost);
    expect(row.serviceFee).toBe(summary.body.feeAmount);
    expect(row.vatAmount).toBe(summary.body.vatAmount);
  });

  it('agrees even when a country overrides the global fee rate', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: { ...BANK } });
    await ctx.db
      .update(schema.countries)
      .set({ feeRateBp: 500, taxRateBp: 1500, vatEnabled: true })
      .where(eq(schema.countries.code, 'EG'));
    const id = await awaitingPayment('Country override agrees', 10000);
    const summary = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/payment`).set(brand());
    expect(summary.body).toMatchObject({ feeRateBp: 500, feeRateSource: 'country', feeAmount: 500, vatAmount: 1575, totalDue: 12075 });
    const paid = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/override.pdf' });
    expect(paid.status).toBe(201);
    expect(paid.body.amount).toBe(12075);
    expect(paid.body.feeRateBp).toBe(500);
  });
});

describe('a gift campaign', () => {
  const setGift = (amount: number | null, vat = { taxRateBp: 1400 as number | null, vatEnabled: true }) =>
    ctx.db
      .update(schema.countries)
      .set({ giftFeeAmount: amount, taxRateBp: vat.taxRateBp, vatEnabled: vat.vatEnabled })
      .where(eq(schema.countries.code, 'EG'));

  async function giftCampaign(name: string, participants = 2) {
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name, startsOn: dayFrom(1), endsOn: dayFrom(21), compensation: 'GIFT', landingUrl: 'https://example.com/landing' });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    await request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ status: 'COLLECTING_RESPONSES' });
    const influencers = await ctx.db.select({ id: schema.influencers.id }).from(schema.influencers).where(eq(schema.influencers.isVisible, true)).limit(participants);
    // Gift invitations carry no amount at all: the gift is the value, and there is nothing to accept a
    // price on.
    await ctx.db.insert(schema.invitations).values(influencers.map((row) => ({ campaignId: id, influencerId: row.id, status: 'COMPLETED' as const, offerNet: null })));
    return id;
  }

  it('charges the fixed fee per participating influencer, with VAT on the fee alone', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: { ...BANK } });
    await setGift(25000);
    const id = await giftCampaign('حملة هدايا', 2);
    const paid = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/gift.pdf' });
    expect(paid.status).toBe(201);
    // Two participants at 25,000 each, and 14% VAT on that fee: the influencer cost is genuinely zero.
    expect(paid.body).toMatchObject({ influencerCost: 0, serviceFee: 50000, vatAmount: 7000, amount: 57000, feeRateBp: null });
  });

  it('refuses to price when the country has no gift fee, rather than making the campaign free', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: { ...BANK } });
    await setGift(null);
    const id = await giftCampaign('حملة هدايا بلا سعر', 1);
    const res = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/gift2.pdf' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('GIFT_FEE_NOT_SET');
  });

  it('does not fire the cash refusal on a campaign whose influencers agreed to join without a price', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: { ...BANK } });
    await setGift(10000);
    const id = await giftCampaign('حملة هدايا تالتة', 1);
    const res = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/gift3.pdf' });
    expect(res.status).toBe(201);
    expect(res.body.amount).toBe(11400);
  });

  it('closes a counter-offer on a gift invitation, because there is no amount to differ from', async () => {
    await setGift(10000);
    const id = await giftCampaign('حملة هدايا رابعة', 1);
    const [invitation] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.campaignId, id));
    const res = await request(ctx.http()).post(`/v1/influencer/invitations/${invitation.id}/propose-price`).set({ Authorization: `Bearer ${seed.influencerToken}` }).send({ net: 5000 });
    // Not hers to propose on is also a refusal; what matters is that no cash amount is created.
    expect(res.status).toBeGreaterThanOrEqual(400);
    const [after] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitation.id));
    expect(after.proposedNet).toBeNull();
    expect(after.status).toBe('COMPLETED');
  });
});

describe('the gift cost read', () => {
  it('validates on the way out and says it is a gift, with lines that explain the fee', async () => {
    await ctx.db
      .update(schema.countries)
      .set({ giftFeeAmount: 25000, taxRateBp: 1400, vatEnabled: true })
      .where(eq(schema.countries.code, 'EG'));
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'حملة هدايا للقراءة', startsOn: dayFrom(1), endsOn: dayFrom(21), compensation: 'GIFT', landingUrl: 'https://example.com/landing' });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    const influencers = await ctx.db.select({ id: schema.influencers.id }).from(schema.influencers).where(eq(schema.influencers.isVisible, true)).limit(2);
    await ctx.db.insert(schema.invitations).values(influencers.map((row) => ({ campaignId: id, influencerId: row.id, status: 'COMPLETED' as const, offerNet: null })));

    const res = await request(ctx.http()).get(`/v1/admin/campaigns/${id}/cost`).set(admin());
    // The response schema is the thing that broke here: a GIFT line that the wire shape did not admit.
    expect(res.status).toBe(200);
    expect(res.body.compensation).toBe('GIFT');
    expect(res.body.influencerCost).toBe(0);
    expect(res.body.giftParticipants).toBe(2);
    expect(res.body.feeAmount).toBe(50000);
    expect(res.body.vatAmount).toBe(7000);
    expect(res.body.totalDue).toBe(57000);
    expect(res.body.lines).toHaveLength(2);
    expect(res.body.lines.every((line: { basis: string; amount: number }) => line.basis === 'GIFT' && line.amount === 0)).toBe(true);
  });

  it('keeps the mode on the read once a receipt exists, so it is never inferred from a zero cost', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: { ...BANK } });
    await ctx.db
      .update(schema.countries)
      .set({ giftFeeAmount: 10000, taxRateBp: null, vatEnabled: false })
      .where(eq(schema.countries.code, 'EG'));
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'حملة هدايا مدفوعة', startsOn: dayFrom(1), endsOn: dayFrom(21), compensation: 'GIFT', landingUrl: 'https://example.com/landing' });
    const id = created.body.id as string;
    await request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ status: 'COLLECTING_RESPONSES' });
    const [one] = await ctx.db.select({ id: schema.influencers.id }).from(schema.influencers).where(eq(schema.influencers.isVisible, true)).limit(1);
    await ctx.db.insert(schema.invitations).values({ campaignId: id, influencerId: one.id, status: 'COMPLETED' as const, offerNet: null });
    const paid = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/gift-read.pdf' });
    expect(paid.status).toBe(201);

    const res = await request(ctx.http()).get(`/v1/admin/campaigns/${id}/cost`).set(admin());
    expect(res.status).toBe(200);
    expect(res.body.compensation).toBe('GIFT');
    expect(res.body.source).toBe('payment');
    expect(res.body.totalDue).toBe(10000);
  });
});

describe('the console reads a campaign\'s payment', () => {
  beforeEach(async () => {
    // The fee asserted below is the global rate. An earlier block leaves a country rate on EG, and a
    // country rate wins over the global one, so the fallback has to be made explicit here.
    await ctx.db
      .update(schema.countries)
      .set({ feeRateBp: null, taxRateBp: null, vatEnabled: false })
      .where(eq(schema.countries.code, 'EG'));
  });

  it('answers not-paid with a null payment, and a missing campaign with 404', async () => {
    const id = await awaitingPayment('حملة بلا تحويل');
    const notPaid = await request(ctx.http()).get(`/v1/admin/campaigns/${id}/payment`).set(admin());
    expect(notPaid.status).toBe(200);
    // A null is the answer, not an empty list and not a 404: a 404 is also what a wrong campaign id
    // returns, and the console could not tell "not paid" from "no such campaign".
    expect(notPaid.body.payment).toBeNull();
    expect(notPaid.body.campaignId).toBe(id);
    expect(notPaid.body.campaignStatus).toBe('AWAITING_APPROVAL');

    const missing = await request(ctx.http()).get(`/v1/admin/campaigns/${randomUUID()}/payment`).set(admin());
    expect(missing.status).toBe(404);
  });

  it('answers the receipt the brand submitted, with the fee the arithmetic produced', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: BANK });
    const id = await awaitingPayment('حملة بتحويل', 40000);
    const submitted = await request(ctx.http())
      .post(`/v1/brand/campaigns/${id}/payment`)
      .set(brand())
      .send({ receiptKey: 'receipts/admin-read.pdf', reference: 'TRX-9' });
    expect(submitted.status).toBe(201);

    const res = await request(ctx.http()).get(`/v1/admin/campaigns/${id}/payment`).set(admin());
    expect(res.status).toBe(200);
    expect(res.body.payment).toMatchObject({
      id: submitted.body.id,
      amount: 44000,
      feeAmount: 4000,
      reference: 'TRX-9',
      receiptKey: 'receipts/admin-read.pdf',
      status: 'SUBMITTED',
    });
    expect(res.body.payment.submittedAt).toBeTruthy();
    // The console links to the receipt with the payment id, so the id has to be the one it can use.
    expect(res.body.payment.id).toBe(submitted.body.id);
  });
});

describe('a notification that fails after the money was recorded', () => {
  /** Runs `body` with the journal write failing, then puts the real one back. */
  async function withBrokenJournal(body: () => Promise<void>) {
    const notifications = ctx.app.get(NotificationsService) as unknown as { emit: (...args: unknown[]) => Promise<unknown> };
    const real = notifications.emit;
    notifications.emit = vi.fn().mockRejectedValue(new Error('journal down'));
    try {
      await body();
    } finally {
      notifications.emit = real;
    }
  }

  it('answers a filed receipt with the payment, not with a 500 the brand would retry', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: { ...BANK } });
    const id = await awaitingPayment('Broken journal on submit');
    await withBrokenJournal(async () => {
      const res = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/broken.pdf' });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ status: 'SUBMITTED' });
    });
    // The receipt is on file, which is what the brand would otherwise retry into a refusal about.
    const [row] = await ctx.db.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.campaignId, id));
    expect(row.status).toBe('SUBMITTED');
    expect(await campaignStatus(id)).toBe('PAID_AWAITING_VERIFICATION');
  });

  it('answers an approval with the approved payment, not with "already reviewed" on the retry', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: { ...BANK } });
    const id = await awaitingPayment('Broken journal on approve');
    const filed = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/broken-2.pdf' });
    expect(filed.status).toBe(201);
    await request(ctx.http()).post(`/v1/admin/payments/${filed.body.id}/verify`).set(admin());
    await withBrokenJournal(async () => {
      const res = await request(ctx.http()).post(`/v1/admin/payments/${filed.body.id}/approve`).set(admin()).send({ note: 'وصل التحويل' });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ status: 'APPROVED' });
    });
    expect(await campaignStatus(id)).toBe('ACTIVE');
  });
});
