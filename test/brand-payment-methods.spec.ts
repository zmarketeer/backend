import request from 'supertest';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, dayFrom, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { SettingsService } from '../src/modules/platform/settings.service.js';

/**
 * The brand's saved payment methods. The point of the feature is that a brand stops retyping the account it
 * pays from, so each test is about what a brand gets back: which one is the default, what the screen is
 * allowed to show, and whether the words a saved method speaks are the words the receipt speaks.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);
const otherBrand = () => headers(seed.glowOwnerToken, seed.mixedCurrencyBrandId);
const IBAN = 'EG380019000500000000263180002';

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 12);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  await ctx.app.get(SettingsService).set('billing', { feeRateBp: 1000, bank: { bankName: '', accountName: '', iban: '' } });
  // The seeded brand is shared by every test in this file, so each one starts from no saved methods rather
  // than from whatever the test before it left behind. A list assertion that counts rows is only an
  // assertion if the rows are this test's.
  await ctx.db.delete(schema.brandPaymentMethods);
});

const save = (body: Record<string, unknown>, as = brand()) => request(ctx.http()).post('/v1/brand/payment-methods').set(as).send(body);
const list = (as = brand()) => request(ctx.http()).get('/v1/brand/payment-methods').set(as);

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

describe('a brand\'s saved payment methods', () => {
  it('makes the first one saved the default by itself, and the second one not', async () => {
    const first = await save({ method: 'TRANSFER', iban: IBAN, label: 'الحساب الرئيسي' });
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ method: 'TRANSFER', isDefault: true });

    const second = await save({ method: 'INSTAPAY', instapayAddress: 'brand@instapay' });
    expect(second.status).toBe(201);
    expect(second.body).toMatchObject({ method: 'INSTAPAY', isDefault: false });

    // Default first, so a form that takes the first row is right without asking.
    const all = await list();
    expect(all.status).toBe(200);
    expect(all.body.map((row: any) => row.method)).toEqual(['TRANSFER', 'INSTAPAY']);
    expect(all.body.filter((row: any) => row.isDefault)).toHaveLength(1);
  });

  it('says which wallet a saved wallet is, and nothing for the rails that have no provider', async () => {
    const wallet = await save({ method: 'DIGITAL_WALLET', walletProvider: 'VODAFONE_CASH', walletPhone: '01012345678' });
    expect(wallet.status).toBe(201);
    expect(wallet.body).toMatchObject({ method: 'DIGITAL_WALLET', walletProvider: 'VODAFONE_CASH' });

    // Two wallets with the same provider still differ by phone, but a brand holding two providers used to see two
    // rows whose only difference was a number it had to read. The provider is the code the store holds.
    await save({ method: 'DIGITAL_WALLET', walletProvider: 'ETISALAT_CASH', walletPhone: '01198765432' });
    const transfer = await save({ method: 'TRANSFER', iban: IBAN });

    const rows = (await list()).body;
    expect(rows.map((row: any) => row.walletProvider)).toEqual(['VODAFONE_CASH', 'ETISALAT_CASH', null]);
    expect(transfer.body.walletProvider).toBeNull();
  });

  it('removing the default leaves none rather than promoting another', async () => {
    const first = (await save({ method: 'TRANSFER', iban: IBAN })).body;
    await save({ method: 'DIGITAL_WALLET', walletProvider: 'VODAFONE_CASH', walletPhone: '01012345678' });

    expect((await request(ctx.http()).delete(`/v1/brand/payment-methods/${first.id}`).set(brand())).status).toBe(200);
    const rows = (await list()).body;
    expect(rows).toHaveLength(1);
    // The brand chose which one it pays with. A promotion is a choice it did not make.
    expect(rows[0].isDefault).toBe(false);
  });

  it('moves the default in one transaction, so there is never a moment with two', async () => {
    const first = (await save({ method: 'TRANSFER', iban: IBAN })).body;
    const second = (await save({ method: 'INSTAPAY', instapayAddress: 'brand@instapay' })).body;

    const moved = await request(ctx.http()).post(`/v1/brand/payment-methods/${second.id}/default`).set(brand());
    expect(moved.status).toBe(201);
    expect(moved.body).toMatchObject({ id: second.id, isDefault: true });

    const rows = (await list()).body;
    expect(rows.filter((row: any) => row.isDefault).map((row: any) => row.id)).toEqual([second.id]);
    expect(rows.find((row: any) => row.id === first.id).isDefault).toBe(false);
    // The database is the guard, not the service: a second default cannot be written even by a direct insert.
    await expect(
      ctx.db.insert(schema.brandPaymentMethods).values({ brandId: seed.brandId, method: 'TRANSFER', iban: IBAN, isDefault: true }),
    ).rejects.toThrow();
  });

  it('masks the destination on the way out, so the stored value is never sent whole', async () => {
    await save({ method: 'TRANSFER', iban: IBAN });
    await save({ method: 'DIGITAL_WALLET', walletProvider: 'VODAFONE_CASH', walletPhone: '01012345678' });
    await save({ method: 'INSTAPAY', instapayAddress: 'brand@instapay' });

    const body = JSON.stringify((await list()).body);
    expect(body).not.toContain(IBAN);
    expect(body).not.toContain('01012345678');
    expect(body).not.toContain('brand@instapay');

    const rows = (await list()).body;
    expect(rows[0].display).toBe(`${IBAN.slice(0, 4)}${'•'.repeat(IBAN.length - 8)}${IBAN.slice(-4)}`);
    expect(rows[1].display).toBe(`0101${'•'.repeat(4)}678`);
    expect(rows[2].display).toBe('b•••@instapay');
  });

  it('refuses a rail with no destination, and a TRANSFER that carries a wallet number', async () => {
    expect((await save({ method: 'TRANSFER' })).status).toBe(400);
    expect((await save({ method: 'TRANSFER', iban: 'EG00WRONG' })).status).toBe(400);
    expect((await save({ method: 'DIGITAL_WALLET', walletProvider: 'VODAFONE_CASH' })).status).toBe(400);
    // The extra rail's value is dropped rather than stored beside the one that counts.
    const saved = await save({ method: 'TRANSFER', iban: IBAN, walletPhone: '01012345678' });
    expect(saved.status).toBe(201);
    const [row] = await ctx.db.select().from(schema.brandPaymentMethods).where(eq(schema.brandPaymentMethods.id, saved.body.id));
    expect(row.walletPhone).toBeNull();
  });

  it('answers another brand\'s id with not found rather than acting on it', async () => {
    const mine = (await save({ method: 'TRANSFER', iban: IBAN })).body;
    expect((await request(ctx.http()).delete(`/v1/brand/payment-methods/${mine.id}`).set(otherBrand())).status).toBe(404);
    expect((await request(ctx.http()).post(`/v1/brand/payment-methods/${mine.id}/default`).set(otherBrand())).status).toBe(404);
    // And the row is still there, untouched.
    expect((await list()).body).toHaveLength(1);
  });

  it('speaks the payment\'s words: a saved DIGITAL_WALLET method is what the receipt endpoint accepts', async () => {
    const saved = await save({ method: 'DIGITAL_WALLET', walletProvider: 'VODAFONE_CASH', walletPhone: '01012345678' });
    expect(saved.status).toBe(201);

    // A receipt can only be filed when the platform has said where money lands, which is a different fact
    // from the method the brand paid with.
    await ctx.app.get(SettingsService).set('billing', {
      feeRateBp: 1000,
      bank: { bankName: 'بنك مصر', accountName: 'ZMarketeer', iban: 'EG380019000500000000263180002' },
    });
    const campaignId = await awaitingPayment('دفع من محفظة');
    const receipt = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaignId}/payment`)
      .set(brand())
      .send({ receiptKey: 'receipts/wallet.pdf', method: 'DIGITAL_WALLET', walletProvider: 'VODAFONE_CASH', walletPhone: '01012345678', reference: 'W-1' });
    expect(receipt.status).toBe(201);

    const [payment] = await ctx.db.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.campaignId, campaignId));
    // The saved method's word and the payment's word are the same word, which is the whole point: if the
    // saved list said WALLET while the receipt said DIGITAL_WALLET, this row would disagree with the screen.
    expect(payment.fundingSource).toBe('DIGITAL_WALLET');
    expect(payment.fundingSource).toBe(saved.body.method);
  });
});
