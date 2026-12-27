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

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

describe('a brand filling its own wallet', () => {
  it('states the floor and the window from settings, and where to send the money', async () => {
    const res = await request(ctx.http()).get('/v1/brand/wallet/topups/terms').set(brand());
    expect(res.status).toBe(200);
    expect(res.body.minimumAmount).toBe(1000);
    expect(res.body.staleAfterHours).toBe(48);
    expect(res.body.bank).toMatchObject({ bankName: expect.any(String), accountName: expect.any(String), iban: expect.any(String) });
  });

  it('refuses an amount under the floor, and says what the floor is', async () => {
    const res = await submit({ amount: 999 });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('TOPUP_BELOW_MINIMUM');
    expect(res.body.minimumAmount).toBe(1000);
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
