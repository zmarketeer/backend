import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '../src/db/db.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * Self-serve wallet top-ups.
 *
 * The shape these cases pin, in the order a brand meets it: submit with a receipt and the wallet does not move;
 * an admin confirms and exactly one credit appears, once; an admin refuses and nothing appears at all, with the
 * reason the brand reads; and a second decision on the same row changes nothing. Every one of those is a
 * guarantee the database carries, not a check in a service, so each case is written to fail if the guard is
 * removed rather than if the happy path is broken.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => ({ Authorization: `Bearer ${seed.ownerToken}`, 'X-Brand-Id': seed.brandId });
const otherBrand = () => ({ Authorization: `Bearer ${seed.glowOwnerToken}`, 'X-Brand-Id': seed.mixedCurrencyBrandId });
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

let keyCounter = 0;
const receiptKey = (brandId = seed.brandId) => `brands/${brandId}/receipt/${++keyCounter}-receipt.jpg`;

const walletEgp = async () => {
  const res = await request(ctx.http()).get('/v1/brand/wallet').set(brand());
  expect(res.status).toBe(200);
  const row = res.body.currencies.find((entry: { currency: string }) => entry.currency === 'EGP');
  return row?.available ?? 0;
};

const submit = (body: Record<string, unknown> = {}) =>
  request(ctx.http())
    .post('/v1/brand/wallet/topups')
    .set(brand())
    .send({ amount: 250000, currency: 'EGP', method: 'BANK_TRANSFER', receiptKey: receiptKey(), ...body });

/**
 * Where the platform's money lands, filled in the way the console fills it.
 *
 * The destinations start empty on a fresh database, and a method with no destination is refused - so a case about
 * submitting a transfer has to set the account it would transfer to first. That is the same order a real deployment
 * goes through, which is why it is here rather than in a fixture.
 */
const setDestinations = (billing: { instapay?: string; wallets?: { provider: string; number: string }[] }) =>
  ctx.db
    .insert(schema.platformSettings)
    .values({
      key: 'billing',
      value: {
        feeRateBp: 1000,
        bank: { bankName: 'بنك مصر', accountName: 'ZMarketeer', iban: 'EG380019000500000000263180002' },
        instapay: '',
        wallets: [],
        ...billing,
      } as never,
    })
    .onConflictDoUpdate({
      target: schema.platformSettings.key,
      set: {
        value: {
          feeRateBp: 1000,
          bank: { bankName: 'بنك مصر', accountName: 'ZMarketeer', iban: 'EG380019000500000000263180002' },
          instapay: '',
          wallets: [],
          ...billing,
        } as never,
      },
    });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
  await setDestinations({});
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

describe('a brand filling its own wallet', () => {
  it('states the floor and the window from settings, and where to send the money', async () => {
    const res = await request(ctx.http()).get('/v1/brand/wallet/topups/terms').set(brand());
    expect(res.status).toBe(200);
    expect(res.body.minimumAmount).toBe(1000);
    // What the floor is a number of. Without it a panel has to guess a currency for a brand whose wallet is empty,
    // and the guess arrives as an empty string that the three-letter check refuses before the request is sent.
    expect(res.body.currency).toBe('EGP');
    expect(res.body.staleAfterHours).toBe(48);
    expect(res.body.bank).toMatchObject({ bankName: expect.any(String), accountName: expect.any(String), iban: expect.any(String) });
    // Only the bank has a destination on a fresh database, so the panel is told exactly that.
    expect(res.body.instapay).toBeNull();
    expect(res.body.wallets).toEqual([]);
    expect(res.body.availableMethods).toEqual(['BANK_TRANSFER']);
    // The picker's ceiling, from the same setting the upload route enforces, so a brand knows the limit before
    // choosing a file rather than from a refusal at the last step of paying.
    expect(res.body.maxUploadMb).toBe(25);
  });

  it('moves the stated upload ceiling with the setting it is read from', async () => {
    await ctx.db
      .insert(schema.platformSettings)
      .values({ key: 'uploads', value: { maxUploadMb: 7, chatAttachmentMaxMb: 50 } as never })
      .onConflictDoUpdate({
        target: schema.platformSettings.key,
        set: { value: { maxUploadMb: 7, chatAttachmentMaxMb: 50 } as never },
      });
    const res = await request(ctx.http()).get('/v1/brand/wallet/topups/terms').set(brand());
    expect(res.body.maxUploadMb).toBe(7);
    await ctx.db
      .insert(schema.platformSettings)
      .values({ key: 'uploads', value: { maxUploadMb: 25, chatAttachmentMaxMb: 50 } as never })
      .onConflictDoUpdate({
        target: schema.platformSettings.key,
        set: { value: { maxUploadMb: 25, chatAttachmentMaxMb: 50 } as never },
      });
  });

  it('refuses a method with no destination rather than taking a receipt for money it never said where to send', async () => {
    const instapay = await submit({ method: 'INSTAPAY', instapayAddress: 'brand@instapay' });
    expect(instapay.status, JSON.stringify(instapay.body)).toBe(409);
    expect(instapay.body.code).toBe('TOPUP_METHOD_UNAVAILABLE');
    expect(instapay.body.availableMethods).toEqual(['BANK_TRANSFER']);

    const wallet = await submit({ method: 'DIGITAL_WALLET', walletProvider: 'VODAFONE_CASH', walletPhone: '01000000000' });
    expect(wallet.status).toBe(409);
    expect(wallet.body.code).toBe('TOPUP_METHOD_UNAVAILABLE');
  });

  it('takes the method once its destination exists, and says so on the terms', async () => {
    await setDestinations({ instapay: 'zmarketeer@instapay', wallets: [{ provider: 'VODAFONE_CASH', number: '01012345678' }] });
    const terms = await request(ctx.http()).get('/v1/brand/wallet/topups/terms').set(brand());
    expect(terms.body.instapay).toBe('zmarketeer@instapay');
    expect(terms.body.wallets).toEqual([{ provider: 'VODAFONE_CASH', number: '01012345678' }]);
    expect(terms.body.availableMethods).toEqual(['BANK_TRANSFER', 'INSTAPAY', 'DIGITAL_WALLET']);

    const instapay = await submit({ method: 'INSTAPAY', instapayAddress: 'brand@instapay' });
    expect(instapay.status, JSON.stringify(instapay.body)).toBe(201);
    expect(instapay.body.method).toBe('INSTAPAY');

    const wallet = await submit({ method: 'DIGITAL_WALLET', walletProvider: 'VODAFONE_CASH', walletPhone: '01000000000' });
    expect(wallet.status, JSON.stringify(wallet.body)).toBe(201);
  });

  it('refuses an amount under the floor, and says what the floor is and what it is in', async () => {
    const res = await submit({ amount: 999 });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('TOPUP_BELOW_MINIMUM');
    expect(res.body.minimumAmount).toBe(1000);
    expect(res.body.currency).toBe('EGP');
    expect(res.body.message).toContain('EGP');
  });

  /**
   * Every receiving rail is Egyptian and settles in EGP - an Egyptian IBAN, InstaPay, and Egyptian mobile wallets -
   * so a top-up in another currency can never be paid. It is refused before the row exists, because `confirm`
   * credits the ledger in the row's own currency: a confirmed USD row would create money in a currency nobody sent.
   */
  it('refuses a currency the platform cannot receive, and names the one it can', async () => {
    const res = await submit({ amount: 5000, currency: 'USD' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('TOPUP_CURRENCY_UNSUPPORTED');
    expect(res.body.currency).toBe('USD');
    expect(res.body.acceptedCurrencies).toEqual(['EGP']);
    // No row was written: the refusal is at the door, not a flag on a dead end somebody has to clear later.
    const queue = await request(ctx.http()).get('/v1/admin/wallet/topups').set(admin());
    expect(queue.body.items.some((row: { currency: string }) => row.currency === 'USD')).toBe(false);
  });

  it('moves the stated floor currency with the setting it is read from', async () => {
    await ctx.db
      .insert(schema.platformSettings)
      .values({ key: 'walletTopup', value: { minimumAmount: 1000, currency: 'SAR', staleAfterHours: 48 } as never })
      .onConflictDoUpdate({
        target: schema.platformSettings.key,
        set: { value: { minimumAmount: 1000, currency: 'SAR', staleAfterHours: 48 } as never },
      });
    const terms = await request(ctx.http()).get('/v1/brand/wallet/topups/terms').set(brand());
    expect(terms.body.currency).toBe('SAR');
    const refused = await submit({ amount: 500, currency: 'SAR' });
    expect(refused.status).toBe(400);
    expect(refused.body.currency).toBe('SAR');
    await ctx.db
      .insert(schema.platformSettings)
      .values({ key: 'walletTopup', value: { minimumAmount: 1000, currency: 'EGP', staleAfterHours: 48 } as never })
      .onConflictDoUpdate({
        target: schema.platformSettings.key,
        set: { value: { minimumAmount: 1000, currency: 'EGP', staleAfterHours: 48 } as never },
      });
  });

  it('refuses a receipt key that is not under this brand\'s own prefix', async () => {
    const res = await submit({ receiptKey: receiptKey(seed.mixedCurrencyBrandId) });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('TOPUP_RECEIPT_NOT_YOURS');
  });

  it('accepts a submission and leaves the balance exactly where it was', async () => {
    const before = await walletEgp();
    const res = await submit();
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('SUBMITTED');
    expect(res.body.reference).toMatch(/^TOP-[A-Z0-9]{6}$/);
    // The whole point of the shape: a submitted top-up is not money yet.
    expect(await walletEgp()).toBe(before);
    const entries = await request(ctx.http()).get('/v1/brand/wallet/entries').set(brand());
    expect(entries.body.items.some((row: { id: string }) => row.id === res.body.ledgerEntryId)).toBe(false);
  });

  it('credits once on confirmation, and a second confirmation changes nothing', async () => {
    const before = await walletEgp();
    const created = await submit({ amount: 150000 });
    expect(created.status).toBe(201);

    const confirmed = await request(ctx.http()).post(`/v1/admin/wallet/topups/${created.body.id}/confirm`).set(admin()).send({ statementReference: 'TRX-9001' });
    expect(confirmed.status).toBe(201);
    expect(confirmed.body.status).toBe('CONFIRMED');
    expect(confirmed.body.ledgerEntryId).toBeTruthy();
    expect(await walletEgp()).toBe(before + 150000);

    // One TRANSFER_IN row for this top-up, and only one, however many times confirm is pressed.
    const rows = await ctx.db
      .select()
      .from(schema.brandLedgerEntries)
      .where(eq(schema.brandLedgerEntries.topupId, created.body.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'TRANSFER_IN', amount: 150000, currency: 'EGP', campaignId: null });

    const again = await request(ctx.http()).post(`/v1/admin/wallet/topups/${created.body.id}/confirm`).set(admin()).send({});
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('TOPUP_NOT_PENDING');
    expect(await walletEgp()).toBe(before + 150000);
  });

  it('the database itself refuses a second TRANSFER_IN for the same top-up', async () => {
    // The claim in confirm() is the first guard; this is the second, and it is the one that would hold if a future
    // caller wrote a credit without going through confirm(). Proved directly rather than through the route,
    // because the route's own guard would answer first and hide whether the index exists at all.
    const created = await submit({ amount: 130000 });
    expect(created.status).toBe(201);
    const confirmed = await request(ctx.http()).post(`/v1/admin/wallet/topups/${created.body.id}/confirm`).set(admin()).send({});
    expect(confirmed.status).toBe(201);

    await expect(
      ctx.db.insert(schema.brandLedgerEntries).values({
        brandId: seed.brandId,
        currency: 'EGP',
        kind: 'TRANSFER_IN',
        amount: 130000,
        topupId: created.body.id,
        reason: 'محاولة تانية',
      }),
    ).rejects.toThrow();
  });

  it('cancels with a reason the brand reads, and credits nothing', async () => {
    const before = await walletEgp();
    const created = await submit({ amount: 300000 });

    // No reason is refused: a brand told nothing about a refused transfer sees money disappear.
    const noReason = await request(ctx.http()).post(`/v1/admin/wallet/topups/${created.body.id}/cancel`).set(admin()).send({});
    expect(noReason.status).toBe(400);

    const cancelled = await request(ctx.http())
      .post(`/v1/admin/wallet/topups/${created.body.id}/cancel`)
      .set(admin())
      .send({ reason: 'التحويل مش موجود في كشف الحساب' });
    expect(cancelled.status).toBe(201);
    expect(cancelled.body.status).toBe('CANCELLED');
    expect(await walletEgp()).toBe(before);

    const rows = await ctx.db.select().from(schema.brandLedgerEntries).where(eq(schema.brandLedgerEntries.topupId, created.body.id));
    expect(rows).toHaveLength(0);

    // The brand's own list carries the admin's words, and the row is not counted as pending work.
    const mine = await request(ctx.http()).get('/v1/brand/wallet/topups').set(brand());
    const row = mine.body.items.find((item: { id: string }) => item.id === created.body.id);
    expect(row).toMatchObject({ status: 'CANCELLED', cancelReason: 'التحويل مش موجود في كشف الحساب' });

    // And a confirmed row cannot be cancelled afterwards.
    const confirmed = await submit({ amount: 200000 });
    await request(ctx.http()).post(`/v1/admin/wallet/topups/${confirmed.body.id}/confirm`).set(admin()).send({});
    const late = await request(ctx.http()).post(`/v1/admin/wallet/topups/${confirmed.body.id}/cancel`).set(admin()).send({ reason: 'متأخر' });
    expect(late.status).toBe(409);
  });

  it('shows a brand only its own top-ups, and the queue carries the brand name for the console', async () => {
    const created = await submit({ amount: 120000 });
    const mine = await request(ctx.http()).get('/v1/brand/wallet/topups').set(brand());
    expect(mine.body.items.some((item: { id: string }) => item.id === created.body.id)).toBe(true);
    const theirs = await request(ctx.http()).get('/v1/brand/wallet/topups').set(otherBrand());
    expect(theirs.body.items.some((item: { id: string }) => item.id === created.body.id)).toBe(false);

    // A brand cannot open another brand's receipt by naming its id.
    const notMine = await request(ctx.http()).get(`/v1/brand/wallet/topups/${created.body.id}/receipt`).set(otherBrand());
    expect(notMine.status).toBe(404);

    const queue = await request(ctx.http()).get('/v1/admin/wallet/topups').set(admin());
    expect(queue.status).toBe(200);
    const row = queue.body.items.find((item: { id: string }) => item.id === created.body.id);
    expect(row).toMatchObject({ brandId: seed.brandId, status: 'SUBMITTED', stale: false });
    expect(row.brandName).toBeTruthy();
  });
});
