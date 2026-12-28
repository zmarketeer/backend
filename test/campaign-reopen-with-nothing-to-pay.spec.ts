import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, dayFrom, headers, seededContext, type TestCtx } from './helpers.js';
import { SettingsService } from '../src/modules/platform/settings.service.js';

/**
 * A campaign that closed its answers with nobody accepted (#441).
 *
 * Closing responses on a campaign where every invitation expired, or everyone declined, put it in
 * AWAITING_PAYMENT with a final cost of zero. Nothing could be paid - `submit` refuses a zero cost - and
 * AWAITING_PAYMENT had no way back, so the only exit was to cancel a campaign the brand wanted to run. The
 * screen then offered a payment block that could not be paid, which is the defect class the card names: a
 * control that claims something nothing performs.
 *
 * Two halves are pinned here: the reopen exists, and a campaign with nothing to pay does not answer payable.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

/** A campaign submitted and sent to nobody: it collects answers, and there is nobody to accept. */
async function emptyCampaign(name: string) {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name, startsOn: dayFrom(3), endsOn: dayFrom(23), budget: 50_000, landingUrl: 'https://example.com/landing' });
  expect(created.status).toBe(201);
  const id = created.body.id as string;
  await ctx.app.get(SettingsService).set('billing', {
    feeRateBp: 1000,
    bank: { bankName: 'CIB', accountName: 'Nile Foods', iban: 'EG380019000500000000263180002' },
  });
  const sent = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ status: 'COLLECTING_RESPONSES' });
  expect(sent.status, String(sent.text).slice(0, 200)).toBe(201);
  return id;
}

describe('a campaign with nothing to pay', () => {
  it('does not answer payable, and refuses the payment with the way out named', async () => {
    const id = await emptyCampaign('مفيش حد قبل');
    const closed = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ status: 'AWAITING_PAYMENT' });
    expect(closed.status, String(closed.text).slice(0, 200)).toBe(201);

    const summary = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/payment`).set(brand());
    expect(summary.status, String(summary.text).slice(0, 300)).toBe(200);
    // The screen draws its payment block from this, so false is what stops an unpayable block being offered.
    expect(summary.body.payable).toBe(false);

    const refused = await request(ctx.http())
      .post(`/v1/brand/campaigns/${id}/payment`)
      .set(brand())
      .send({ receiptKey: 'receipts/nothing-to-pay.pdf', reference: 'TRX-1' });
    expect(refused.status).toBe(409);
    expect(String(refused.body.message)).toMatch(/Reopen the answers/);
  });

  it('reopens the answers from AWAITING_PAYMENT, so the campaign is not thrown away', async () => {
    const id = await emptyCampaign('هيرجع يفتح تاني');
    expect((await request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ status: 'AWAITING_PAYMENT' })).status).toBe(201);

    const reopened = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ status: 'COLLECTING_RESPONSES' });
    expect(reopened.status, String(reopened.text).slice(0, 300)).toBe(201);
    expect(reopened.body.status).toBe('COLLECTING_RESPONSES');

    // And it can be closed again: the round trip is a loop, not a one-way door.
    const closedAgain = await request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ status: 'AWAITING_PAYMENT' });
    expect(closedAgain.status, String(closedAgain.text).slice(0, 300)).toBe(201);
    expect(closedAgain.body.status).toBe('AWAITING_PAYMENT');
  });
});
