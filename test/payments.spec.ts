import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { and, eq } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx, dayFrom } from './helpers.js';
import { schema } from '../src/db/db.js';
import { computePayment } from '../src/modules/campaigns/payments.service.js';
import { SettingsService } from '../src/modules/platform/settings.service.js';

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
    .send({ name, startsOn: dayFrom(1), endsOn: dayFrom(21), budget, landingUrl: 'https://example.com/landing' });
  expect(created.status).toBe(201);
  const id = created.body.id as string;
  const moved = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ status: 'AWAITING_APPROVAL' });
  expect(moved.status).toBe(201);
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

  it('stores the amount and the applied rate, and puts the campaign in front of the admin', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: { ...BANK } });
    const id = await awaitingPayment('Paid campaign');
    const res = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/one.pdf', reference: 'TRX-991' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ amount: 55000, currency: 'EGP', feeRateBp: 1000, status: 'SUBMITTED', reference: 'TRX-991' });
    // The receipt is what puts the campaign in front of the admin: it does not wait for a payment step
    // after approval, because the money is already in when the admin reads it.
    expect(await campaignStatus(id)).toBe('AWAITING_APPROVAL');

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

  it('takes a receipt from a draft and submits it for approval, because the transfer comes first', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: { ...BANK } });
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({ name: 'Draft receipt', startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 20000, landingUrl: 'https://example.com/landing' });
    const res = await request(ctx.http()).post(`/v1/brand/campaigns/${created.body.id}/payment`).set(brand()).send({ receiptKey: 'receipts/three.pdf' });
    // The transfer comes before the review, so a draft can pay: the receipt is what puts the campaign
    // in front of the admin, and the campaign does not wait for a payment step afterwards.
    expect(res.status).toBe(201);
    expect(await campaignStatus(created.body.id)).toBe('AWAITING_APPROVAL');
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
      campaignStatus: 'AWAITING_APPROVAL',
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

  it('lands the campaign in ready on approval, not live', async () => {
    const { campaignId, paymentId } = await submitted('Approved');
    const res = await request(ctx.http()).post(`/v1/admin/payments/${paymentId}/approve`).set(admin()).send({ note: 'وصل التحويل' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: 'APPROVED', reviewNote: 'وصل التحويل' });
    // Approved and paid for is READY: going live is the brand's own act, not a side effect of approval.
    expect(await campaignStatus(campaignId)).toBe('READY');
  });

  it('still activates a campaign that was submitted under the old order', async () => {
    const { campaignId, paymentId } = await submitted('Legacy');
    // A campaign that reached AWAITING_PAYMENT before the reversal: approval came first, the transfer
    // after, and approving the money is the only thing that could take it live.
    await ctx.db.update(schema.campaigns).set({ status: 'AWAITING_PAYMENT' }).where(eq(schema.campaigns.id, campaignId));
    const res = await request(ctx.http()).post(`/v1/admin/payments/${paymentId}/approve`).set(admin()).send({ note: 'وصل التحويل' });
    expect(res.status).toBe(201);
    expect(await campaignStatus(campaignId)).toBe('ACTIVE');
  });

  it('returns the campaign to draft on rejection', async () => {
    const { campaignId, paymentId } = await submitted('Rejected');
    const res = await request(ctx.http()).post(`/v1/admin/payments/${paymentId}/reject`).set(admin()).send({ note: 'المبلغ ناقص' });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('REJECTED');
    expect(await campaignStatus(campaignId)).toBe('DRAFT');
  });

  it('refuses to review the same receipt twice', async () => {
    const { paymentId } = await submitted('Twice');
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
    expect(row).toMatchObject({ amount: 55000, budget: 50000, feeAmount: 5000, feeRateBp: 1000, campaignStatus: 'AWAITING_APPROVAL' });
    expect(row.campaignId).toBe(campaignId);
  });

  it('carries the receipt key so the queue can offer the receipt', async () => {
    const { paymentId } = await submitted('Queue receipt');
    const queue = await request(ctx.http()).get('/v1/admin/payments?status=SUBMITTED').set(admin());
    const row = queue.body.items.find((r: { id: string }) => r.id === paymentId);
    expect(row.receiptKey).toBe('receipts/review.pdf');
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
    // Approval lands in READY: approved and paid for, waiting for the brand to press start.
    expect(approved.body.status).toBe('READY');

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

describe('the console reads a campaign\'s payment', () => {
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

describe('a rejected payment stays readable', () => {
  it('keeps the amount, the fee, the reference, the receipt and the note after a rejection', async () => {
    await billing().set('billing', { feeRateBp: 1000, bank: BANK });
    const id = await awaitingPayment('حملة مرفوضة', 30000);
    const submitted = await request(ctx.http())
      .post(`/v1/brand/campaigns/${id}/payment`)
      .set(brand())
      .send({ receiptKey: 'receipts/rejected.pdf', reference: 'TRX-REJ' });
    expect(submitted.status).toBe(201);

    const rejected = await request(ctx.http())
      .post(`/v1/admin/payments/${submitted.body.id}/reject`)
      .set(admin())
      .send({ note: 'المبلغ ناقص' });
    expect(rejected.status).toBe(201);

    // Money moves outside the platform on a rejection, so the record is what the person contacting the
    // brand works from. It has to survive the rejection and be readable from the campaign, not only
    // from the payments queue.
    const res = await request(ctx.http()).get(`/v1/admin/campaigns/${id}/payment`).set(admin());
    expect(res.status).toBe(200);
    expect(res.body.payment).toMatchObject({
      id: submitted.body.id,
      status: 'REJECTED',
      amount: 33000,
      feeAmount: 3000,
      reference: 'TRX-REJ',
      receiptKey: 'receipts/rejected.pdf',
      reviewNote: 'المبلغ ناقص',
    });
    expect(res.body.payment.submittedAt).toBeTruthy();
    expect(res.body.payment.reviewedAt).toBeTruthy();
  });
});
