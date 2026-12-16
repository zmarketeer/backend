import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx, dayFrom } from './helpers.js';
import { schema } from '../src/db/db.js';
import { SettingsService } from '../src/modules/platform/settings.service.js';

/**
 * `GET /v1/brand/campaigns/:id/payment` answers two different questions behind one shape, and a brand
 * screen prints money from it. These pin which question it answered and which figures belong to which:
 *
 * - before a receipt, today's quote, and a receipt may be submitted;
 * - after a receipt, the figures that were charged, and no receipt may be submitted again;
 * - the influencer's share always comes from the agreements, because a receipt written before an
 *   invitation completed stores a zero that would otherwise be read as "she is owed nothing".
 *
 * The portal reads `budget` under a heading that means the influencer's share. `budget` is the campaign's
 * own budget, so `influencerCost` is the field that answers that question and this is where it is pinned.
 */

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);
const billing = () => ctx.app.get(SettingsService);

const BANK = { bankName: 'بنك مصر', accountName: 'ZMarketeer', iban: 'EG380019000500000000263180002' };

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 12);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  await billing().set('billing', { feeRateBp: 1000, bank: { ...BANK } });
});

/** A campaign that is ready to pay: submitted, with one influencer who agreed a price. */
async function readyToPay(name: string, agreed: number) {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({ name, startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 50000, landingUrl: 'https://example.com/landing' });
  expect(created.status).toBe(201);
  const id = created.body.id as string;
  const moved = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ status: 'AWAITING_APPROVAL' });
  expect(moved.status).toBe(201);
  const [influencer] = await ctx.db
    .select({ id: schema.influencers.id })
    .from(schema.influencers)
    .where(eq(schema.influencers.isVisible, true))
    .limit(1);
  await ctx.db.insert(schema.invitations).values({ campaignId: id, influencerId: influencer.id, status: 'COMPLETED', offerNet: agreed });
  return id;
}

async function pay(id: string) {
  const submitted = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/paid.pdf' });
  expect(submitted.status).toBe(201);
  return submitted.body as { id: string; amount: number };
}

describe('the payment summary says which question it answered', () => {
  it('is a provisional quote before a receipt, and payable', async () => {
    const id = await readyToPay('Provisional', 2000);
    const res = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/payment`).set(brand());
    expect(res.status).toBe(200);
    expect(res.body.source).toBe('provisional');
    expect(res.body.payable).toBe(true);
    expect(res.body.payment).toBeNull();
    // The influencer's share is the agreed price, and the total is that plus the fee on it.
    expect(res.body.influencerCost).toBe(2000);
    expect(res.body.feeAmount).toBe(200);
    expect(res.body.totalDue).toBe(2000 + 200 + res.body.vatAmount);
  });

  it('quotes the frozen figures after a receipt, and stops offering the form', async () => {
    const id = await readyToPay('Paid', 2000);
    const quoted = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/payment`).set(brand());
    const paid = await pay(id);
    // The platform changes its rate after the brand has transferred: the answer must not move with it.
    await billing().set('billing', { feeRateBp: 2500, bank: { ...BANK } });
    const res = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/payment`).set(brand());
    expect(res.body.source).toBe('payment');
    expect(res.body.totalDue).toBe(paid.amount);
    expect(res.body.totalDue).toBe(quoted.body.totalDue);
    expect(res.body.feeRateBp).toBe(1000);
    expect(res.body.feeAmount).toBe(quoted.body.feeAmount);
    // Paid is not payable: the form must not be offered on money already taken.
    expect(res.body.payable).toBe(false);
  });

  it('reads the influencer share from the agreements, not from a receipt that predates them', async () => {
    const id = await readyToPay('Snapshot was early', 2850);
    const paid = await pay(id);
    // A receipt written while no invitation had completed stores zero. That is the state the portal saw:
    // a campaign that pays an influencer 2,850 with a stored influencer cost of 0.
    await ctx.db.update(schema.campaignPayments).set({ influencerCost: 0 }).where(eq(schema.campaignPayments.id, paid.id));
    const res = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/payment`).set(brand());
    expect(res.body.source).toBe('payment');
    expect(res.body.influencerCost).toBe(2850);
    // The charged figures stay exactly what was charged.
    expect(res.body.totalDue).toBe(paid.amount);
  });

  it('returns null rather than zero where the platform has no rate to quote', async () => {    await billing().set('billing', { feeRateBp: null, bank: { ...BANK } });
    const id = await readyToPay('No rate', 1000);
    const res = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/payment`).set(brand());
    expect(res.body.source).toBe('provisional');
    expect(res.body.feeAmount).toBeNull();
    expect(res.body.totalDue).toBeNull();
    expect(res.body.payable).toBe(false);
    // The share that was agreed is known even when the platform cannot price a fee on it.
    expect(res.body.influencerCost).toBe(1000);
  });

  it('says a receipt exists and hands back its own status, so a rejected one is not read as paid', async () => {
    const id = await readyToPay('Rejected receipt', 2000);
    const paid = await pay(id);
    // The platform rejects the transfer. The row stays, and `source` keeps meaning "these are the frozen
    // figures of a receipt" - it has never meant "money was taken". The status is what says which.
    await ctx.db.update(schema.campaignPayments).set({ status: 'REJECTED', reviewNote: 'the reference does not match' }).where(eq(schema.campaignPayments.id, paid.id));
    const res = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/payment`).set(brand());
    // A rejection is not a charge, so the answer goes back to today's quote - which is what a resubmission
    // will charge - and the rejected row travels so the portal can say why the form is back.
    expect(res.body.source).toBe('provisional');
    expect(res.body.payment).toMatchObject({ id: paid.id, status: 'REJECTED', reviewNote: 'the reference does not match' });
    expect(res.body.payable).toBe(true);

    // And the path is genuinely open: a second receipt is accepted, and the newest row decides from then on.
    const again = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/paid-again.pdf' });
    expect(again.status).toBe(201);
    const after = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/payment`).set(brand());
    expect(after.body.source).toBe('payment');
    expect(after.body.payment).toMatchObject({ id: again.body.id, status: 'SUBMITTED' });
    expect(after.body.payable).toBe(false);
  });

  it('keeps the form shut while a receipt is being checked', async () => {
    const id = await readyToPay('Pending receipt', 2000);
    const paid = await pay(id);
    await ctx.db.update(schema.campaignPayments).set({ status: 'SUBMITTED' }).where(eq(schema.campaignPayments.id, paid.id));
    const res = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/payment`).set(brand());
    expect(res.body.source).toBe('payment');
    expect(res.body.payable).toBe(false);
    const second = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/second.pdf' });
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('RECEIPT_ALREADY_SUBMITTED');
  });

  it('does not offer the form on a campaign whose state submit() refuses', async () => {
    const id = await readyToPay('Paused', 102_000);
    // Paused after the quote: the total is still known and the bank is still configured, so the only thing
    // standing between the brand and a form it cannot use is the state. It has no receipt, which is what the
    // portal keys its figures on, so without this the card renders a receipt form and the submit answers 409.
    await ctx.db.update(schema.campaigns).set({ status: 'PAUSED' }).where(eq(schema.campaigns.id, id));
    const res = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/payment`).set(brand());
    expect(res.body.source).toBe('provisional');
    expect(res.body.totalDue).not.toBeNull();
    expect(res.body.payable).toBe(false);

    // And the submit agrees, which is the whole point of one list read by both.
    const submitted = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/payment`).set(brand()).send({ receiptKey: 'receipts/paused.pdf' });
    expect(submitted.status).toBe(409);
  });
});
