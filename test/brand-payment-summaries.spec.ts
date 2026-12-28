import request from 'supertest';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, dayFrom, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { SettingsService } from '../src/modules/platform/settings.service.js';

/**
 * The billing page's batched read.
 *
 * The page cannot draw a tab until it has every money campaign's summary, because the receipt is what decides
 * which tab a campaign belongs to. The point of this read is that it is the same answer the campaign's own
 * statement page gets - a page whose table and detail disagree is worse than a slow page - and that it is one
 * request, which is the reason the route exists at all.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);
const batch = (ids: string[], as = brand()) =>
  request(ctx.http()).get(`/v1/brand/campaign-payment-summaries?ids=${ids.map(encodeURIComponent).join(',')}`).set(as);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  await ctx.app.get(SettingsService).set('billing', {
    feeRateBp: 1000,
    bank: { bankName: 'CIB', accountName: 'Nile Foods', iban: 'EG380019000500000000263180002' },
  });
});

/** A campaign sitting where a receipt can be submitted, the way the payments spec builds one. */
async function awaitingPayment(name: string, budget = 50000) {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name, startsOn: dayFrom(1), endsOn: dayFrom(21), budget, landingUrl: 'https://example.com/landing' });
  expect(created.status).toBe(201);
  const id = created.body.id as string;
  expect((await request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ status: 'AWAITING_APPROVAL' })).status).toBe(201);
  const [influencer] = await ctx.db.select({ id: schema.influencers.id }).from(schema.influencers).where(eq(schema.influencers.isVisible, true)).limit(1);
  await ctx.db.insert(schema.invitations).values({ campaignId: id, influencerId: influencer.id, status: 'COMPLETED', offerNet: budget });
  return id;
}

describe('the billing page\'s batched payment summaries', () => {
  it('answers every campaign in one request, and each answer is the one its own statement page gives', async () => {
    const first = await awaitingPayment('حملة أولى', 50_000);
    const second = await awaitingPayment('حملة ثانية', 30_000);
    // A receipt on the first, with figures that are deliberately not today's quote: a batch that recomputed
    // instead of reading the frozen ones would answer a different number for the campaign that has paid.
    const [submitter] = await ctx.db.select({ id: schema.users.id }).from(schema.users).limit(1);
    await ctx.db.insert(schema.campaignPayments).values({
      campaignId: first,
      amount: 11_111,
      currency: 'EGP',
      serviceFee: 1_111,
      vatAmount: 111,
      feeRateBp: 500,
      vatRateBp: 1400,
      influencerCost: 9_889,
      submittedByUserId: submitter!.id,
      status: 'SUBMITTED',
    } as never);

    const res = await batch([first, second]);
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    expect(res.body.missing).toEqual([]);
    expect(res.body.items.map((row: any) => row.campaignId)).toEqual([first, second]);

    // The whole point: the same derivation. A table drawn from a second computation is a table that can
    // disagree with the page a person opens next.
    for (const id of [first, second]) {
      const single = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/payment`).set(brand());
      expect(single.status, String(single.text).slice(0, 300)).toBe(200);
      const fromBatch = res.body.items.find((row: any) => row.campaignId === id);
      expect(fromBatch).toEqual(single.body);
    }
  });

  it('names an id it did not answer for instead of answering for it', async () => {
    const mine = await awaitingPayment('حملة تالتة', 20_000);
    // A campaign that exists and is not this brand's: the seeded second brand's, read with this brand's token.
    const [other] = await ctx.db
      .select({ id: schema.campaigns.id })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.brandId, seed.mixedCurrencyBrandId))
      .limit(1);

    const res = await batch([mine, other!.id, '00000000-0000-4000-8000-000000000000']);
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    expect(res.body.items.map((row: any) => row.campaignId)).toEqual([mine]);
    expect(res.body.missing).toEqual([other!.id, '00000000-0000-4000-8000-000000000000']);
  });

  it('refuses a list that is not campaign ids, and a page longer than the cap', async () => {
    const notIds = await batch(['not-a-uuid']);
    expect(notIds.status).toBe(400);
    const tooMany = await batch(Array.from({ length: 201 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`));
    expect(tooMany.status).toBe(400);
  });

  it('is refused to someone who is not the brand', async () => {
    const id = await awaitingPayment('حملة رابعة', 10_000);
    const res = await batch([id], headers(seed.influencerToken, seed.brandId));
    expect(res.status).toBe(403);
  });
});
