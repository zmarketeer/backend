import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, dayFrom, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { BrandClosureService } from '../src/modules/wallet/brand-closure.service.js';
import { BrandLedgerService } from '../src/modules/wallet/brand-ledger.service.js';

/**
 * A brand leaving: the request, the freeze, and the manual return.
 *
 * The point of the freeze is that the snapshot means something, so the test that matters most is the last one:
 * a brand with an open request is refused a new campaign, and the moment it withdraws it can create one again.
 * The refusal has to name the request and how to undo it - a generic "not allowed" is what this work exists to
 * replace.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let closure: BrandClosureService;
let ledger: BrandLedgerService;

const brand = () => headers(seed.ownerToken, seed.brandId);
const platform = () => ({ Authorization: `Bearer ${seed.adminToken}` });
const createCampaign = () =>
  request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'حملة اختبار', startsOn: dayFrom(2), endsOn: dayFrom(12), branchIds: [seed.branchIds[0]], budget: 100000 });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 8);
  closure = ctx.app.get(BrandClosureService);
  ledger = ctx.app.get(BrandLedgerService);
}, 120_000);

afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  await ctx.db.delete(schema.brandClosureRequests);
  await ctx.db.delete(schema.brandLedgerEntries);
});

/** A brand with money in its wallet, so a return has something to return. */
async function funded(amount = 50_000, currency = 'EGP') {
  await ledger.creditTransfer(ctx.db as never, {
    brandId: seed.brandId,
    currency,
    amount,
    campaignId: null as never,
    paymentId: null as never,
    reason: 'إيداع',
  });
}

describe('the credit at close', () => {
  it('reads the balance as the sum of entries, per currency, and never across them', async () => {
    await funded(30_000, 'EGP');
    await funded(7_000, 'SAR');
    const figures = await ledger.figures(ctx.db as never, seed.brandId);
    expect(figures.map((f) => ({ currency: f.currency, available: f.available }))).toEqual([
      { currency: 'EGP', available: 30_000 },
      { currency: 'SAR', available: 7_000 },
    ]);
  });
});

describe('the closure request', () => {
  it('stores the balance it saw when it was written, not a live figure', async () => {
    await funded(30_000);
    const row = await closure.request(seed.brandId, null, 'بنقفل الحساب');
    expect(row.balance).toEqual([{ currency: 'EGP', available: 30_000 }]);
    expect(row.status).toBe('PENDING');

    // Money moves after the request: the snapshot stays what it was, which is the whole reason it is stored.
    await funded(5_000);
    const [again] = await ctx.db.select().from(schema.brandClosureRequests).where(eq(schema.brandClosureRequests.id, row.id));
    expect(again!.balance).toEqual([{ currency: 'EGP', available: 30_000 }]);
  });

  it('refuses a second open request, because two reviews of one balance is one too many', async () => {
    await closure.request(seed.brandId, null, null);
    await expect(closure.request(seed.brandId, null, null)).rejects.toMatchObject({
      response: { code: 'CLOSURE_REQUEST_ALREADY_OPEN' },
    });
  });
});

describe('the manual return', () => {
  it('writes one REFUND entry naming the admin and the method, and closes the request', async () => {
    await funded(30_000);
    const row = await closure.request(seed.brandId, null, null);
    const adminId = (await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'admin@zmarketeer.com')))[0]!.id;

    const { request: closed, entry } = await closure.returnBalance(row.id, adminId, {
      currency: 'EGP',
      amount: 30_000,
      method: 'تحويل بنكي بالاتفاق مع العميل',
      reference: 'TRX-9001',
    });

    expect(closed.status).toBe('RETURNED');
    expect(entry).toMatchObject({ kind: 'REFUND', amount: 30_000, currency: 'EGP', actorUserId: adminId, externalRef: 'TRX-9001' });
    // The balance is a sum of entries, so a return that wrote a row shows up as zero available rather than as a
    // second number stored somewhere else.
    const figures = await ledger.figures(ctx.db as never, seed.brandId);
    expect(figures.find((f) => f.currency === 'EGP')?.available).toBe(0);
  });

  it('refuses to return more than the brand holds, and writes nothing', async () => {
    await funded(10_000);
    const row = await closure.request(seed.brandId, null, null);
    const adminId = (await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'admin@zmarketeer.com')))[0]!.id;

    await expect(
      closure.returnBalance(row.id, adminId, { currency: 'EGP', amount: 10_001, method: 'تحويل بنكي', reference: null }),
    ).rejects.toMatchObject({ response: { code: 'CLOSURE_RETURN_EXCEEDS_BALANCE' } });

    const entries = await ctx.db.select().from(schema.brandLedgerEntries).where(eq(schema.brandLedgerEntries.kind, 'REFUND'));
    expect(entries).toHaveLength(0);
  });
});

describe('the freeze', () => {
  it('refuses a new campaign while the request is open, and lets the brand create one the moment it withdraws', async () => {
    const before = await createCampaign();
    expect(before.status).toBeLessThan(300);

    await closure.request(seed.brandId, null, null);

    const refused = await createCampaign();
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('BRAND_CLOSURE_REQUEST_OPEN');
    // The refusal says what to do about it, not just that it is refused.
    expect(refused.body.message).toContain('Withdraw the request first');

    const withdrawn = await request(ctx.http()).delete('/v1/brand/closure-request').set(brand());
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.body.status).toBe('WITHDRAWN');

    // The same breath: the freeze is the presence of an open request, so withdrawing is the whole unfreeze.
    const allowed = await createCampaign();
    expect(allowed.status).toBeLessThan(300);
  });

  it('names the request to an admin reader, so the review has the row and not just a brand id', async () => {
    const row = await closure.request(seed.brandId, null, null);
    const listed = await request(ctx.http()).get(`/v1/admin/brands/${seed.brandId}/closure-requests`).set(platform());
    expect(listed.status).toBe(200);
    expect(listed.body.items.map((item: { id: string }) => item.id)).toContain(row.id);
  });
});
