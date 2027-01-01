import { and, eq, ne } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { schema } from '../src/db/db.js';
import { endOfDayOn } from '../src/common/local-day.js';
import { createTestApp, dayFrom, seededContext, type TestCtx } from './helpers.js';

/**
 * The influencer wallet: what the settlement ledger owes her, what she can ask for, and what happens to
 * a request.
 *
 * The wallet holds no balance of its own, so these cases are written against the ledger's rows: available
 * is the payable remainder on campaigns the brand has paid for, a request holds its amount, and approving
 * one is the only thing that moves money out of the ledger. A rejection has to give the amount back
 * without a second write, which is exactly what a reservation buys.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let ownerUserId: string;
let adminUserId: string;

const influencer = () => ({ Authorization: `Bearer ${seed.influencerToken}` });
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });
const owner = () => ({ Authorization: `Bearer ${seed.ownerToken}`, 'X-Brand-Id': seed.brandId });

/** A campaign of her own, and whether the brand has paid the platform for it. */
async function campaign(opts: { currency?: string; brandPaid?: boolean; name?: string; endsIn?: number } = {}) {
  const [row] = await ctx.db
    .insert(schema.campaigns)
    .values({
      brandId: seed.brandId,
      name: opts.name ?? `wallet-${Math.random().toString(36).slice(2, 8)}`,
      currency: opts.currency ?? 'EGP',
      budget: 1_000_000,
      status: 'ACTIVE',
      // An offset from today, in the timezone the service reads: a pinned date turns this fixture red
      // at midnight without one line of code changing, which is what happened to the campaign fixtures.
      startsOn: dayFrom(-10),
      // Money waits 72 hours after its campaign ends before it can be asked for, so a wallet fixture's
      // campaign has ended unless the case is about the wait itself.
      endsOn: dayFrom(opts.endsIn ?? -4),
    })
    .returning();
  if (opts.brandPaid) {
    await ctx.db.insert(schema.campaignPayments).values({
      campaignId: row.id,
      amount: 1_100_000,
      budget: 1_000_000,
      currency: row.currency,
      feeRateBp: 1000,
      receiptKey: 'receipts/test.pdf',
      status: 'APPROVED',
      submittedByUserId: ownerUserId,
      reviewedByUserId: adminUserId,
      reviewedAt: new Date(),
    });
  }
  return row;
}

/** One settlement row for her, written straight into the ledger the wallet reads. */
async function ledgerRow(
  campaignRow: typeof schema.campaigns.$inferSelect,
  opts: { amount: number; status?: 'ACCRUED' | 'PAYABLE' | 'PAID' | 'VOID'; paidAmount?: number },
) {
  const [invitation] = await ctx.db
    .insert(schema.invitations)
    .values({
      campaignId: campaignRow.id,
      influencerId: seed.influencerProfileId,
      status: 'COMPLETED',
      executionStatus: 'CHECKED_IN',
      offerNet: opts.amount,
    })
    .returning();
  const [row] = await ctx.db
    .insert(schema.settlements)
    .values({
      campaignId: campaignRow.id,
      invitationId: invitation.id,
      influencerId: seed.influencerProfileId,
      brandId: campaignRow.brandId,
      currency: campaignRow.currency,
      amount: opts.amount,
      basis: 'OFFER_ACCEPTED',
      status: opts.status ?? 'PAYABLE',
      paidAmount: opts.paidAmount ?? 0,
      ...(opts.status === 'PAID' ? { paidAt: new Date() } : {}),
    })
    .returning();
  // A row that is payable or paid is payable because a coverage was approved, and the pay action derives that
  // from the data before any money moves. A fixture without it is a row the product could not have written.
  if (row.status === 'PAYABLE' || row.status === 'PAID') {
    await ctx.db
      .insert(schema.coverages)
      .values({ invitationId: invitation.id, platform: 'INSTAGRAM', format: 'POST', deliverableKey: 'INSTAGRAM:POST', status: 'APPROVED', url: 'https://example.com/p', reviewedAt: new Date() });
  }
  return row;
}

const wallet = async (currency = 'EGP') => {
  const res = await request(ctx.http()).get('/v1/influencer/wallet').set(influencer()).expect(200);
  return {
    body: res.body,
    currency: res.body.currencies.find((entry: any) => entry.currency === currency),
  };
};

const ask = (body: Record<string, unknown>) => request(ctx.http()).post('/v1/influencer/wallet/withdrawals').set(influencer()).send(body as never);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 6);
  const [ownerUser] = await ctx.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, 'owner1@zmarketeer.com'));
  const [adminUser] = await ctx.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, 'admin@zmarketeer.com'));
  ownerUserId = ownerUser.id;
  adminUserId = adminUser.id;
}, 180000);

beforeEach(async () => {
  // Saved payout methods outlive a withdrawal, so they are cleared here rather than left to the cascade.
  await ctx.db.delete(schema.influencerPayoutMethods);
  await ctx.db.delete(schema.withdrawals);
  await ctx.db.delete(schema.settlements);
  await ctx.db.delete(schema.campaigns);
  await ctx.db
    .insert(schema.platformSettings)
    .values({ key: 'wallet', value: { minimumWithdrawal: 500 } })
    .onConflictDoUpdate({ target: schema.platformSettings.key, set: { value: { minimumWithdrawal: 500 } } });
  // The guarantee period starts at its seed every time: a change in one case must not leak into the next.
  await ctx.db.delete(schema.guaranteePeriods);
  await ctx.db.insert(schema.guaranteePeriods).values({ hours: 72, effectiveFrom: new Date('1970-01-01T00:00:00Z') });
});

afterAll(async () => {
  await ctx.close();
});

describe('what she can withdraw', () => {
  it('counts only payable work on a campaign the brand has paid for', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    await ledgerRow(await campaign({ brandPaid: false }), { amount: 2000 });
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 1500, status: 'ACCRUED' });
    const { currency } = await wallet();
    expect(currency).toMatchObject({
      currency: 'EGP',
      payable: 3000,
      available: 3000,
      reserved: 0,
      awaitingBrandPayment: 2000,
      accrued: 1500,
      paid: 0,
      minimumWithdrawal: 500,
    });
  });

  it('never adds one currency to another', async () => {
    await ledgerRow(await campaign({ brandPaid: true, currency: 'EGP' }), { amount: 3000 });
    await ledgerRow(await campaign({ brandPaid: true, currency: 'SAR' }), { amount: 800 });
    const { body } = await wallet();
    expect(body.currencies.map((entry: any) => entry.currency)).toEqual(['EGP', 'SAR']);
    expect(body.currencies.find((entry: any) => entry.currency === 'SAR')).toMatchObject({ available: 800 });
  });

  // No ledger rows means no balances, so the list is empty rather than a single zero row. A zero row
  // would have to name a currency, and the only one we could name is her country's - which states a
  // balance in a currency we never read, for an account we may not even be able to place. Issue #609
  // asked for the zero row and was closed on this: a screen that wants to show her something here
  // draws its own empty state, and the API does not invent a currency to make a card render.
  it('answers an account with no ledger rows at all with no currencies, not a zero', async () => {
    const { body } = await wallet();
    expect(body.currencies).toEqual([]);
    expect(body.minimumWithdrawal).toBe(500);
  });

  it('shows what was already paid, and keeps a partly paid row payable for its remainder', async () => {
    const paid = await campaign({ brandPaid: true });
    await ledgerRow(paid, { amount: 4000, status: 'PAID', paidAmount: 4000 });
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000, paidAmount: 1000 });
    const { currency } = await wallet();
    expect(currency).toMatchObject({ payable: 2000, available: 2000, paid: 5000 });
  });
});

describe('asking for a withdrawal', () => {
  it('holds the amount so the same money cannot be asked for twice', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    const first = await ask({ amount: 2000, currency: 'EGP', method: 'BANK_TRANSFER', iban: 'EG380019000500000000263180002' }).expect(201);
    expect(first.body).toMatchObject({ amount: 2000, currency: 'EGP', status: 'REQUESTED', method: 'BANK_TRANSFER' });

    const after = await wallet();
    expect(after.currency).toMatchObject({ payable: 3000, reserved: 2000, available: 1000 });

    const second = await ask({ amount: 1500, currency: 'EGP', method: 'BANK_TRANSFER', iban: 'EG380019000500000000263180002' }).expect(409);
    expect(second.body).toMatchObject({ code: 'WITHDRAWAL_EXCEEDS_AVAILABLE', available: 1000, reserved: 2000 });
    expect(second.body.message).toContain('1000');
  });

  it('refuses an amount below the minimum, in the API sentence that names it', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    const res = await ask({ amount: 100, currency: 'EGP', method: 'INSTAPAY', instapayAddress: 'maryam@instapay' }).expect(409);
    expect(res.body).toMatchObject({ code: 'WITHDRAWAL_BELOW_MINIMUM', minimumWithdrawal: 500 });
    expect(res.body.message).toContain('500');
  });

  it('takes the minimum from the platform setting rather than a constant', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 9000 });
    await request(ctx.http()).put('/v1/admin/settings/wallet').set(admin()).send({ minimumWithdrawal: 5000 }).expect(200);
    const refused = await ask({ amount: 1000, currency: 'EGP', method: 'BANK_TRANSFER', iban: 'EG380019000500000000263180002' }).expect(409);
    expect(refused.body).toMatchObject({ code: 'WITHDRAWAL_BELOW_MINIMUM', minimumWithdrawal: 5000 });
    await ask({ amount: 5000, currency: 'EGP', method: 'BANK_TRANSFER', iban: 'EG380019000500000000263180002' }).expect(201);
  });

  it('refuses money owed on a campaign the brand has not paid for', async () => {
    await ledgerRow(await campaign({ brandPaid: false }), { amount: 9000 });
    const res = await ask({ amount: 500, currency: 'EGP', method: 'BANK_TRANSFER', iban: 'EG380019000500000000263180002' }).expect(409);
    expect(res.body).toMatchObject({ code: 'WITHDRAWAL_EXCEEDS_AVAILABLE', available: 0 });
  });

  it('refuses a currency she has no rows in, and says which', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    const res = await ask({ amount: 500, currency: 'SAR', method: 'BANK_TRANSFER', iban: 'SA0380000000608010167519' }).expect(409);
    expect(res.body).toMatchObject({ code: 'WITHDRAWAL_NO_BALANCE', currency: 'SAR' });
  });

  it('wants the destination the chosen method actually needs', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    const noIban = await ask({ amount: 500, currency: 'EGP', method: 'BANK_TRANSFER' }).expect(400);
    expect(noIban.body.issues[0].message).toBe('اكتب رقم الآيبان اللي هنحوّل عليه');
    const mixed = await ask({ amount: 500, currency: 'EGP', method: 'INSTAPAY', instapayAddress: 'a@b', iban: 'EG1' }).expect(400);
    expect(mixed.body.issues[0].path).toEqual(['iban']);
    const noPhone = await ask({ amount: 500, currency: 'EGP', method: 'WALLET', walletProvider: 'VODAFONE_CASH' }).expect(400);
    expect(noPhone.body.issues[0].message).toBe('اكتبي رقم المحفظة.');
    await ask({ amount: 500, currency: 'EGP', method: 'WALLET', walletProvider: 'VODAFONE_CASH', walletPhone: '01012345678' }).expect(201);
  });

  it('writes the request into the audit trail', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    const res = await ask({ amount: 500, currency: 'EGP', method: 'BANK_TRANSFER', iban: 'EG380019000500000000263180002' }).expect(201);
    const [row] = await ctx.db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.subjectId, res.body.id), eq(schema.auditEvents.action, 'WITHDRAWAL_REQUESTED')));
    expect(row, 'a request left no audit row').toBeTruthy();
    expect(row.toValue).toMatchObject({ status: 'REQUESTED', amount: 500, currency: 'EGP' });
  });

  it('tells the platform there is a request to decide', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    const res = await ask({ amount: 500, currency: 'EGP', method: 'BANK_TRANSFER', iban: 'EG380019000500000000263180002' }).expect(201);
    const rows = await ctx.db.select().from(schema.notifications).where(eq(schema.notifications.subjectId, res.body.id));
    expect(rows.some((row) => row.category === 'payments' && row.title.includes('طلب سحب'))).toBe(true);
  });
});

describe('the admin decision', () => {
  it('pays the ledger when approved, in part when the amount does not land on a row', async () => {
    const first = await campaign({ brandPaid: true });
    const row = await ledgerRow(first, { amount: 3000 });
    const res = await ask({ amount: 500, currency: 'EGP', method: 'BANK_TRANSFER', iban: 'EG380019000500000000263180002' }).expect(201);

    const approved = await request(ctx.http())
      .post(`/v1/admin/withdrawals/${res.body.id}/approve`)
      .set(admin())
      .send({ transferReference: 'TRF-9911' })
      .expect(201);
    expect(approved.body).toMatchObject({ status: 'APPROVED', transferReference: 'TRF-9911' });

    const [ledger] = await ctx.db.select().from(schema.settlements).where(eq(schema.settlements.id, row.id));
    expect(ledger.paidAmount).toBe(500);
    expect(ledger.status, 'a row paid in part is still payable').toBe('PAYABLE');
    expect(ledger.paymentReference).toBe('TRF-9911');

    const after = await wallet();
    expect(after.currency).toMatchObject({ payable: 2500, available: 2500, reserved: 0, paid: 500 });

    const audit = await ctx.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.subjectId, res.body.id));
    expect(audit.map((row) => row.action)).toContain('WITHDRAWAL_APPROVED');
    const paidRow = await ctx.db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.subjectId, row.id), eq(schema.auditEvents.action, 'SETTLEMENT_PAID')));
    expect(paidRow).toHaveLength(1);
    expect(paidRow[0].toValue).toMatchObject({ paidAmount: 500, status: 'PAYABLE' });
  });

  it('closes a row that the withdrawal pays in full, and refuses a second decision', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    const res = await ask({ amount: 3000, currency: 'EGP', method: 'BANK_TRANSFER', iban: 'EG380019000500000000263180002' }).expect(201);
    await request(ctx.http()).post(`/v1/admin/withdrawals/${res.body.id}/approve`).set(admin()).send({ transferReference: 'TRF-1' }).expect(201);
    const [ledger] = await ctx.db.select().from(schema.settlements).where(eq(schema.settlements.influencerId, seed.influencerProfileId));
    expect(ledger).toMatchObject({ status: 'PAID', paidAmount: 3000 });
    expect(ledger.paidAt).toBeTruthy();
    const again = await request(ctx.http()).post(`/v1/admin/withdrawals/${res.body.id}/approve`).set(admin()).send({ transferReference: 'TRF-2' }).expect(409);
    expect(again.body.code).toBe('WITHDRAWAL_ALREADY_DECIDED');
    const after = await wallet();
    expect(after.currency).toMatchObject({ payable: 0, available: 0, paid: 3000 });
  });

  it('gives the money back on rejection without touching the ledger', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    const res = await ask({ amount: 2000, currency: 'EGP', method: 'BANK_TRANSFER', iban: 'EG380019000500000000263180002' }).expect(201);
    expect((await wallet()).currency.available).toBe(1000);
    const rejected = await request(ctx.http())
      .post(`/v1/admin/withdrawals/${res.body.id}/reject`)
      .set(admin())
      .send({ reason: 'الآيبان مش مطابق لاسم الحساب' })
      .expect(201);
    expect(rejected.body).toMatchObject({ status: 'REJECTED', decisionReason: 'الآيبان مش مطابق لاسم الحساب' });
    const after = await wallet();
    expect(after.currency).toMatchObject({ available: 3000, reserved: 0, paid: 0 });
    const [ledger] = await ctx.db.select().from(schema.settlements).where(eq(schema.settlements.influencerId, seed.influencerProfileId));
    expect(ledger).toMatchObject({ status: 'PAYABLE', paidAmount: 0 });
  });

  it('releases the same way when a transfer fails, and tells her', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    const res = await ask({ amount: 2000, currency: 'EGP', method: 'WALLET', walletProvider: 'VODAFONE_CASH', walletPhone: '01012345678' }).expect(201);
    await request(ctx.http()).post(`/v1/admin/withdrawals/${res.body.id}/fail`).set(admin()).send({ reason: 'رقم المحفظة مش مفعّل' }).expect(201);
    expect((await wallet()).currency).toMatchObject({ available: 3000, reserved: 0 });
    const rows = await ctx.db.select().from(schema.notifications).where(eq(schema.notifications.subjectId, res.body.id));
    const hers = rows.filter((row) => row.title.includes('ما كملش'));
    expect(hers.length).toBeGreaterThan(0);
    expect(hers[0].body).toBe('رقم المحفظة مش مفعّل');
  });

  it('refuses to approve a request the ledger no longer covers', async () => {
    const campaignRow = await campaign({ brandPaid: true });
    const row = await ledgerRow(campaignRow, { amount: 3000 });
    const res = await ask({ amount: 2000, currency: 'EGP', method: 'BANK_TRANSFER', iban: 'EG380019000500000000263180002' }).expect(201);
    // The row is voided while the request waits: an admin tidying up must not leave an approval that
    // would send less than she asked for.
    await ctx.db.update(schema.settlements).set({ status: 'VOID', voidReason: 'اتلغى' }).where(eq(schema.settlements.id, row.id));
    const refused = await request(ctx.http()).post(`/v1/admin/withdrawals/${res.body.id}/approve`).set(admin()).send({ transferReference: 'TRF-3' }).expect(409);
    expect(refused.body).toMatchObject({ code: 'WITHDRAWAL_NOT_COVERED', missing: 2000 });
    const [unchanged] = await ctx.db.select().from(schema.withdrawals).where(eq(schema.withdrawals.id, res.body.id));
    expect(unchanged.status).toBe('REQUESTED');
    // The refusal left a trace. Thrown inside the transaction it would have been rolled back with it, and a
    // refusal that moves no money and writes nothing is indistinguishable from a request that never arrived.
    const [audit] = await ctx.db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.action, 'WITHDRAWAL_APPROVAL_REFUSED'), eq(schema.auditEvents.subjectId, res.body.id)));
    expect(audit).toBeTruthy();
    expect(audit.metadata).toMatchObject({ code: 'WITHDRAWAL_NOT_COVERED' });
  });
});

describe('the queue', () => {
  it('shows the destination before anything is transferred', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    const res = await ask({ amount: 500, currency: 'EGP', method: 'INSTAPAY', instapayAddress: 'maryam@instapay' }).expect(201);
    const queue = await request(ctx.http()).get('/v1/admin/withdrawals?status=REQUESTED').set(admin()).expect(200);
    const row = queue.body.items.find((item: any) => item.id === res.body.id);
    // Her name as the database holds it: the queue is what an admin transfers against, and a matcher that
    // accepts any string would pass on a queue row that names the wrong person.
    const [her] = await ctx.db
      .select({ displayName: schema.influencers.displayName })
      .from(schema.influencers)
      .where(eq(schema.influencers.id, seed.influencerProfileId));
    expect(row).toMatchObject({ instapayAddress: 'maryam@instapay', iban: null, status: 'REQUESTED', influencerName: her.displayName });
    expect(queue.body.total).toBe(1);
  });

  it('is the platform’s own door, and the wallet is hers', async () => {
    await request(ctx.http()).get('/v1/admin/withdrawals').set(influencer()).expect(403);
    await request(ctx.http()).get('/v1/admin/withdrawals').set(owner()).expect(403);
    await request(ctx.http()).get('/v1/influencer/wallet').set(admin()).expect(403);
  });

  it('is her own history, every state', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    const first = await ask({ amount: 500, currency: 'EGP', method: 'BANK_TRANSFER', iban: 'EG380019000500000000263180002' }).expect(201);
    await request(ctx.http()).post(`/v1/admin/withdrawals/${first.body.id}/reject`).set(admin()).send({ reason: 'مش هنقدر' }).expect(201);
    await ask({ amount: 500, currency: 'EGP', method: 'BANK_TRANSFER', iban: 'EG380019000500000000263180002' }).expect(201);
    const history = await request(ctx.http()).get('/v1/influencer/wallet/withdrawals').set(influencer()).expect(200);
    expect(history.body).toHaveLength(2);
    expect(history.body.map((row: any) => row.status).sort()).toEqual(['REJECTED', 'REQUESTED']);
  });
});

describe('the request the admin opens', () => {
  const iban = 'EG380019000500000000263180002';

  it('carries her wallet, a row per currency she has rows in, with this request inside reserved', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    await ledgerRow(await campaign({ brandPaid: true, currency: 'SAR' }), { amount: 900 });
    const res = await ask({ amount: 2000, currency: 'EGP', method: 'BANK_TRANSFER', iban }).expect(201);

    const detail = await request(ctx.http()).get(`/v1/admin/withdrawals/${res.body.id}`).set(admin()).expect(200);
    // The same figures her own screen reads, not a second arithmetic written for the console.
    const hers = (await wallet()).body.currencies.map((entry: any) => ({
      currency: entry.currency,
      available: entry.available,
      reserved: entry.reserved,
      held: entry.held,
      payable: entry.payable,
      awaitingBrandPayment: entry.awaitingBrandPayment,
      paid: entry.paid,
    }));
    expect(detail.body.wallet.currencies).toEqual(hers);
    expect(detail.body.wallet.currencies).toEqual([
      { currency: 'EGP', available: 1000, reserved: 2000, held: 0, payable: 3000, awaitingBrandPayment: 0, paid: 0 },
      { currency: 'SAR', available: 900, reserved: 0, held: 0, payable: 900, awaitingBrandPayment: 0, paid: 0 },
    ]);
  });

  it('names no currency she has no rows in', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    const res = await ask({ amount: 500, currency: 'EGP', method: 'BANK_TRANSFER', iban }).expect(201);
    const detail = await request(ctx.http()).get(`/v1/admin/withdrawals/${res.body.id}`).set(admin()).expect(200);
    expect(detail.body.wallet.currencies.map((entry: any) => entry.currency)).toEqual(['EGP']);
  });

  it('still answers the request when the wallet cannot be read, with the field absent rather than zeroed', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    const res = await ask({ amount: 500, currency: 'EGP', method: 'BANK_TRANSFER', iban }).expect(201);
    // A stored wallet setting that does not parse is what makes the figures unreadable here: the minimum
    // is part of every wallet, so the read cannot answer honestly without it.
    await ctx.db
      .update(schema.platformSettings)
      .set({ value: { minimumWithdrawal: 'not-a-number' } })
      .where(eq(schema.platformSettings.key, 'wallet'));
    const detail = await request(ctx.http()).get(`/v1/admin/withdrawals/${res.body.id}`).set(admin()).expect(200);
    expect(detail.body).toMatchObject({ id: res.body.id, status: 'REQUESTED', amount: 500, currency: 'EGP' });
    expect(detail.body).not.toHaveProperty('wallet');
  });

  it('is on the request read, not on the queue', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    await ask({ amount: 500, currency: 'EGP', method: 'BANK_TRANSFER', iban }).expect(201);
    const queue = await request(ctx.http()).get('/v1/admin/withdrawals').set(admin()).expect(200);
    expect(queue.body.items[0]).not.toHaveProperty('wallet');
  });
});
/** A branch on the campaign's brand, so the invoice has a country to read a tax rate from. */
async function branchOn(campaignRow: typeof schema.campaigns.$inferSelect, countryCode: 'EG' | 'SA') {
  const [branch] = await ctx.db
    .insert(schema.branches)
    .values({
      brandId: campaignRow.brandId,
      name: `branch-${Math.random().toString(36).slice(2, 8)}`,
      countryCode,
      currency: countryCode === 'SA' ? 'SAR' : 'EGP',
    })
    .returning();
  await ctx.db.insert(schema.campaignBranches).values({ campaignId: campaignRow.id, branchId: branch.id });
  return branch;
}

const invoices = () => request(ctx.http()).get('/v1/influencer/wallet/invoices').set(influencer());

describe('her invoices', () => {
  it('is one invoice per line that owes her or paid her, numbered off the row', async () => {
    const owed = await ledgerRow(await campaign({ brandPaid: true, name: 'حملة الفواتير' }), { amount: 3000 });
    // An agreement whose work is not recorded yet has nothing to invoice, and a void line owes nothing.
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 1500, status: 'ACCRUED' });
    const voided = await ledgerRow(await campaign({ brandPaid: true }), { amount: 700 });
    await ctx.db.update(schema.settlements).set({ status: 'VOID' }).where(eq(schema.settlements.id, voided.id));

    const res = await invoices().expect(200);
    expect(res.body.items).toHaveLength(1);
    const invoice = res.body.items[0];
    expect(invoice).toMatchObject({
      settlementId: owed.id,
      status: 'PAYABLE',
      currency: 'EGP',
      campaignName: 'حملة الفواتير',
      brandName: expect.any(String),
      campaignValue: 1_000_000,
      commissionBp: 0,
      commissionAmount: 0,
      amount: 3000,
      net: 3000,
      taxCountryCode: null,
      taxRateBp: null,
    });
    expect(invoice.invoiceNumber).toMatch(/^INV-\d{4}-[0-9A-F]{10}$/);
    // The same row reads the same number again: nothing is allocated, so nothing can move.
    expect((await invoices().expect(200)).body.items[0].invoiceNumber).toBe(invoice.invoiceNumber);
  });

  it('reads the tax from the country its branches sit in, and null until a rate is set', async () => {
    const row = await campaign({ brandPaid: true });
    await ledgerRow(row, { amount: 3000 });
    await branchOn(row, 'EG');
    expect((await invoices().expect(200)).body.items[0]).toMatchObject({ taxCountryCode: 'EG', taxRateBp: null });
    await ctx.db.update(schema.countries).set({ taxRateBp: 1400 }).where(eq(schema.countries.code, 'EG'));
    expect((await invoices().expect(200)).body.items[0]).toMatchObject({ taxCountryCode: 'EG', taxRateBp: 1400 });
    await ctx.db.update(schema.countries).set({ taxRateBp: null }).where(eq(schema.countries.code, 'EG'));
  });

  it('states the tax and the gross on each line, and one total per currency', async () => {
    await ctx.db.update(schema.countries).set({ taxRateBp: 1400 }).where(eq(schema.countries.code, 'EG'));
    await ctx.db.update(schema.countries).set({ taxRateBp: 1500 }).where(eq(schema.countries.code, 'SA'));
    const eg = await campaign({ brandPaid: true });
    await branchOn(eg, 'EG');
    await ledgerRow(eg, { amount: 3000 });
    const sa = await campaign({ brandPaid: true, currency: 'SAR' });
    await branchOn(sa, 'SA');
    await ledgerRow(sa, { amount: 2000 });

    const res = await invoices().expect(200);
    const egLine = res.body.items.find((item: any) => item.currency === 'EGP');
    // 3000 at 14% is 420, and the gross is the two added: the reader is not left to multiply.
    expect(egLine).toMatchObject({ amount: 3000, taxRateBp: 1400, taxAmount: 420, gross: 3420, frozen: false });
    // One total per currency, never one across them: no rate converts EGP into SAR.
    expect(res.body.totals).toEqual(
      expect.arrayContaining([
        { currency: 'EGP', amount: 3000, taxAmount: 420, gross: 3420 },
        { currency: 'SAR', amount: 2000, taxAmount: 300, gross: 2300 },
      ]),
    );
    expect(res.body.totals).toHaveLength(2);

    await ctx.db.update(schema.countries).set({ taxRateBp: null }).where(eq(schema.countries.code, 'EG'));
    await ctx.db.update(schema.countries).set({ taxRateBp: null }).where(eq(schema.countries.code, 'SA'));
  });

  it('says the tax is not set rather than zero, and claims no gross', async () => {
    const row = await campaign({ brandPaid: true });
    await branchOn(row, 'EG');
    await ledgerRow(row, { amount: 3000 });
    const res = await invoices().expect(200);
    const line = res.body.items.find((item: any) => item.currency === 'EGP' && item.amount === 3000);
    expect(line).toMatchObject({ taxRateBp: null, taxAmount: null, gross: null });
    // A total whose tax nobody could compute has no tax and no gross, and still has its amount.
    const total = res.body.totals.find((entry: any) => entry.currency === 'EGP');
    expect(total.amount).toBeGreaterThanOrEqual(3000);
    expect(total.taxAmount).toBeNull();
    expect(total.gross).toBeNull();
  });

  it('freezes the statement when the campaign closes and keeps serving it after the ledger moves', async () => {
    await ctx.db.update(schema.countries).set({ taxRateBp: 1400 }).where(eq(schema.countries.code, 'EG'));
    const row = await campaign({ brandPaid: true });
    await branchOn(row, 'EG');
    const line = await ledgerRow(row, { amount: 3000 });

    await request(ctx.http()).post(`/v1/brand/campaigns/${row.id}/status`).set(owner()).send({ status: 'COMPLETED' }).expect(201);

    const [frozen] = await ctx.db
      .select()
      .from(schema.settlementStatements)
      .where(eq(schema.settlementStatements.settlementId, line.id));
    expect(frozen).toMatchObject({ amount: 3000, taxRateBp: 1400, taxAmount: 420, gross: 3420, currency: 'EGP' });

    // A correction after the close moves the ledger and must not move the document.
    await ctx.db.update(schema.settlements).set({ amount: 9999 }).where(eq(schema.settlements.id, line.id));
    const res = await invoices().expect(200);
    const served = res.body.items.find((item: any) => item.settlementId === line.id);
    expect(served).toMatchObject({ amount: 3000, taxAmount: 420, gross: 3420, frozen: true });

    await ctx.db.update(schema.countries).set({ taxRateBp: null }).where(eq(schema.countries.code, 'EG'));
  });

  it('keeps a cancelled check-in out of the statement and out of the ledger, rather than leaving a line worth nothing', async () => {
    const row = await campaign({ brandPaid: true });
    await branchOn(row, 'EG');
    const line = await ledgerRow(row, { amount: 3000 });

    // A check-in that was cancelled is work nobody will be paid for. Whether the row was written before the
    // cancellation or the cancellation arrived first, it must not be an agreement worth its amount and must not
    // appear on her statement as a line worth nothing.
    await ctx.db.update(schema.invitations).set({ executionStatus: 'CANCELED' }).where(eq(schema.invitations.id, line.invitationId));

    const res = await invoices().expect(200);
    expect(res.body.items.find((item: any) => item.settlementId === line.id)).toBeUndefined();
    // And it is not counted as committed budget either: money that will never be paid is not spent.
    const ledger = await request(ctx.http()).get(`/v1/admin/campaigns/${row.id}/settlements`).set(admin()).expect(200);
    expect(ledger.body.totals.committed).toBe(0);
  });

  it('gives no rate when its branches sit in two countries', async () => {
    const row = await campaign({ brandPaid: true });
    await ledgerRow(row, { amount: 3000 });
    await branchOn(row, 'EG');
    await branchOn(row, 'SA');
    expect((await invoices().expect(200)).body.items[0]).toMatchObject({ taxCountryCode: null, taxRateBp: null });
  });

  it('is hers alone', async () => {
    await request(ctx.http()).get('/v1/influencer/wallet/invoices').set(admin()).expect(403);
    await request(ctx.http()).get('/v1/influencer/wallet/invoices').set(owner()).expect(403);
    const [other] = await ctx.db.select().from(schema.influencers).where(ne(schema.influencers.id, seed.influencerProfileId)).limit(1);
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    const theirs = await ledgerRow(await campaign({ brandPaid: true }), { amount: 2000 });
    await ctx.db.update(schema.settlements).set({ influencerId: other.id }).where(eq(schema.settlements.id, theirs.id));
    const res = await invoices().expect(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].settlementId).not.toBe(theirs.id);
  });
});

describe('the destinations she has already used', () => {
  const iban = 'EG380019000500000000263180002';
  const destinations = () => request(ctx.http()).get('/v1/influencer/wallet/destinations').set(influencer());

  it('offers a destination she was paid to, masked, and the same one only once', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    const first = await ask({ amount: 500, currency: 'EGP', method: 'BANK_TRANSFER', iban }).expect(201);
    await request(ctx.http()).post(`/v1/admin/withdrawals/${first.body.id}/approve`).set(admin()).send({ transferReference: 'TRF-1' }).expect(201);
    await ask({ amount: 500, currency: 'EGP', method: 'BANK_TRANSFER', iban }).expect(201);

    const res = await destinations().expect(200);
    expect(res.body.items).toHaveLength(1);
    const item = res.body.items[0];
    expect(item).toMatchObject({ method: 'BANK_TRANSFER', iban, instapayAddress: null, walletPhone: null });
    // The provider list left the withdraw screen, so the read no longer carries it at all.
    expect(item).not.toHaveProperty('walletProvider');
    expect(item.display).toContain('•');
    expect(item.display.startsWith('EG38')).toBe(true);
    expect(item.display.endsWith('0002')).toBe(true);
    expect(item.display).not.toBe(iban);
  });

  it('does not offer back a destination that was refused or that failed', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    const rejected = await ask({ amount: 500, currency: 'EGP', method: 'BANK_TRANSFER', iban }).expect(201);
    await request(ctx.http()).post(`/v1/admin/withdrawals/${rejected.body.id}/reject`).set(admin()).send({ reason: 'الآيبان مش مطابق لاسم الحساب' }).expect(201);
    const failed = await ask({ amount: 500, currency: 'EGP', method: 'WALLET', walletProvider: 'VODAFONE_CASH', walletPhone: '01012345678' }).expect(201);
    await request(ctx.http()).post(`/v1/admin/withdrawals/${failed.body.id}/fail`).set(admin()).send({ reason: 'الرقم مش مفعّل' }).expect(201);
    expect((await destinations().expect(200)).body.items).toEqual([]);
  });

  it('offers an open request’s destination too, and masks a wallet number', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    await ask({ amount: 500, currency: 'EGP', method: 'WALLET', walletProvider: 'VODAFONE_CASH', walletPhone: '01012345678' }).expect(201);
    const res = await destinations().expect(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({ method: 'WALLET', walletPhone: '01012345678', iban: null });
    expect(res.body.items[0]).not.toHaveProperty('walletProvider');
    expect(res.body.items[0].display).toBe('0101••••678');
  });

  it('masks an InstaPay handle by its first character and its domain', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    await ask({ amount: 500, currency: 'EGP', method: 'INSTAPAY', instapayAddress: 'maryam@instapay' }).expect(201);
    expect((await destinations().expect(200)).body.items[0].display).toBe('m•••@instapay');
  });

  it('is hers alone', async () => {
    await request(ctx.http()).get('/v1/influencer/wallet/destinations').set(admin()).expect(403);
    await request(ctx.http()).get('/v1/influencer/wallet/destinations').set(owner()).expect(403);
    const [other] = await ctx.db.select().from(schema.influencers).where(ne(schema.influencers.id, seed.influencerProfileId)).limit(1);
    await ctx.db.insert(schema.withdrawals).values({ influencerId: other.id, currency: 'EGP', amount: 500, method: 'BANK_TRANSFER', iban: 'SA0380000000608010167519', status: 'APPROVED' });
    expect((await destinations().expect(200)).body.items).toEqual([]);
  });
});

describe('her ledger as one list', () => {
  const transactions = () => request(ctx.http()).get('/v1/influencer/wallet/transactions').set(influencer());

  it('puts a deposit and a request in one list, newest first, with signed amounts', async () => {
    const row = await campaign({ brandPaid: true, name: 'حملة الحركة' });
    const line = await ledgerRow(row, { amount: 3000 });
    const asked = await ask({ amount: 500, currency: 'EGP', method: 'BANK_TRANSFER', iban: 'EG380019000500000000263180002' }).expect(201);

    const res = await transactions().expect(200);
    expect(res.body.items).toHaveLength(2);
    const [newest, oldest] = res.body.items;
    expect(newest).toMatchObject({
      kind: 'WITHDRAWAL',
      amount: -500,
      currency: 'EGP',
      campaignName: null,
      status: 'REQUESTED',
      invoiceNumber: null,
      settlementId: null,
      withdrawalId: asked.body.id,
    });
    expect(oldest).toMatchObject({
      kind: 'DEPOSIT',
      amount: 3000,
      currency: 'EGP',
      campaignName: 'حملة الحركة',
      status: 'PAYABLE',
      settlementId: line.id,
      withdrawalId: null,
    });
    // The same number the invoices read gives that line: the log and the invoice cannot disagree.
    const invoice = (await invoices().expect(200)).body.items[0];
    expect(oldest.invoiceNumber).toBe(invoice.invoiceNumber);
    expect(invoice.invoiceNumber).toMatch(/^INV-\d{4}-[0-9A-F]{10}$/);
  });

  it('leaves out a line that has not reached payable, and a void one', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 1500, status: 'ACCRUED' });
    const voided = await ledgerRow(await campaign({ brandPaid: true }), { amount: 700 });
    await ctx.db.update(schema.settlements).set({ status: 'VOID' }).where(eq(schema.settlements.id, voided.id));
    expect((await transactions().expect(200)).body.items).toEqual([]);
  });

  it('shows a request in every state, with its own state and a negative amount', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    const rejected = await ask({ amount: 500, currency: 'EGP', method: 'BANK_TRANSFER', iban: 'EG380019000500000000263180002' }).expect(201);
    await request(ctx.http()).post(`/v1/admin/withdrawals/${rejected.body.id}/reject`).set(admin()).send({ reason: 'الآيبان مش مطابق لاسم الحساب' }).expect(201);
    const res = await transactions().expect(200);
    const row = res.body.items.find((item: any) => item.withdrawalId === rejected.body.id);
    expect(row).toMatchObject({ kind: 'WITHDRAWAL', status: 'REJECTED', amount: -500, campaignName: null });
  });

  it('is hers alone', async () => {
    await request(ctx.http()).get('/v1/influencer/wallet/transactions').set(admin()).expect(403);
    await request(ctx.http()).get('/v1/influencer/wallet/transactions').set(owner()).expect(403);
    const [other] = await ctx.db.select().from(schema.influencers).where(ne(schema.influencers.id, seed.influencerProfileId)).limit(1);
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    const theirs = await ledgerRow(await campaign({ brandPaid: true }), { amount: 2000 });
    await ctx.db.update(schema.settlements).set({ influencerId: other.id }).where(eq(schema.settlements.id, theirs.id));
    const res = await transactions().expect(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].settlementId).not.toBe(theirs.id);
  });
});

describe('the wait after a campaign ends', () => {
  const iban = 'EG380019000500000000263180002';

  it('holds a line whose campaign ended inside the 72 hours, and releases the same line after', async () => {
    const ended = await campaign({ brandPaid: true, endsIn: -1 });
    await ledgerRow(ended, { amount: 3000 });

    expect((await wallet()).currency).toMatchObject({ payable: 3000, held: 3000, available: 0 });
    const refused = await ask({ amount: 500, currency: 'EGP', method: 'BANK_TRANSFER', iban }).expect(409);
    expect(refused.body).toMatchObject({ code: 'WITHDRAWAL_EXCEEDS_AVAILABLE', available: 0, held: 3000 });
    expect(refused.body.message).toContain('مدة الانتظار');

    // The same line, with its campaign's end four days back: both gates are open and it can be asked for.
    await ctx.db.update(schema.campaigns).set({ endsOn: dayFrom(-4) }).where(eq(schema.campaigns.id, ended.id));
    expect((await wallet()).currency).toMatchObject({ payable: 3000, held: 0, available: 3000 });
    await ask({ amount: 500, currency: 'EGP', method: 'BANK_TRANSFER', iban }).expect(201);
  });

  it('never releases money on a campaign with no end date', async () => {
    const open = await campaign({ brandPaid: true });
    await ctx.db.update(schema.campaigns).set({ endsOn: null }).where(eq(schema.campaigns.id, open.id));
    await ledgerRow(open, { amount: 3000 });
    expect((await wallet()).currency).toMatchObject({ payable: 3000, held: 3000, available: 0 });
  });

  it('has nothing to hold on an agreement whose work is not recorded', async () => {
    await ledgerRow(await campaign({ brandPaid: true, endsIn: -1 }), { amount: 1500, status: 'ACCRUED' });
    expect((await wallet()).currency).toMatchObject({ payable: 0, held: 0, available: 0, accrued: 1500 });
  });

  it('leaves held when a line is voided inside its hold', async () => {
    const line = await ledgerRow(await campaign({ brandPaid: true, endsIn: -1 }), { amount: 3000 });
    await ctx.db.update(schema.settlements).set({ status: 'VOID' }).where(eq(schema.settlements.id, line.id));
    expect((await wallet()).currency).toMatchObject({ payable: 0, held: 0, available: 0 });
  });
});

describe('the guarantee period as a setting', () => {
  const guarantee = () => request(ctx.http()).get('/v1/admin/guarantee-period').set(admin());
  const setGuarantee = (hours: number) => request(ctx.http()).put('/v1/admin/guarantee-period').set(admin()).send({ hours });

  it('reads the seed with no author and no change time', async () => {
    expect((await guarantee().expect(200)).body).toEqual({ hours: 72, updatedAt: null, updatedBy: null });
  });

  it('records who changed it and when, and names them', async () => {
    const res = await setGuarantee(96).expect(200);
    expect(res.body).toMatchObject({ hours: 96, updatedBy: { id: adminUserId, name: expect.any(String) } });
    expect(res.body.updatedAt).toBeTruthy();
    expect((await guarantee().expect(200)).body).toMatchObject({ hours: 96, updatedBy: { id: adminUserId } });
  });

  it('does not freeze money that was already released when the period is raised', async () => {
    await ledgerRow(await campaign({ brandPaid: true, endsIn: -4 }), { amount: 3000 });
    expect((await wallet()).currency).toMatchObject({ available: 3000, held: 0 });
    await setGuarantee(240).expect(200);
    expect((await wallet()).currency).toMatchObject({ available: 3000, held: 0 });
  });

  it('does not release money early when the period is lowered', async () => {
    await ledgerRow(await campaign({ brandPaid: true, endsIn: -1 }), { amount: 3000 });
    expect((await wallet()).currency).toMatchObject({ held: 3000, available: 0 });
    await setGuarantee(0).expect(200);
    expect((await wallet()).currency).toMatchObject({ held: 3000, available: 0 });
  });

  it('uses the hours that were in force at the campaign’s end, not the ones in force now', async () => {
    // A longer period that was already in force when the campaign ended: the line is still held.
    await ctx.db.insert(schema.guaranteePeriods).values({ hours: 120, effectiveFrom: new Date(Date.now() - 200 * 3600 * 1000) });
    await ledgerRow(await campaign({ brandPaid: true, endsIn: -1 }), { amount: 3000 });
    expect((await wallet()).currency).toMatchObject({ held: 3000, available: 0 });
  });

  it('is admin only, and refuses a number that is not a period', async () => {
    await request(ctx.http()).get('/v1/admin/guarantee-period').set(influencer()).expect(403);
    await request(ctx.http()).put('/v1/admin/guarantee-period').set(owner()).send({ hours: 0 }).expect(403);
    await request(ctx.http()).put('/v1/admin/guarantee-period').set(admin()).send({ hours: -1 }).expect(400);
  });
});

/**
 * What a ledger row says about its own money: which campaign it came from, and when its hold ends.
 *
 * The screen draws a timeline from this, so it must be the same instant the balance above it is built
 * from. Reading the hours as of the campaign's end is what makes a later change to the period unable to
 * move a line that already ended, and the cases below pin that by comparing two lines rather than by
 * recomputing the instant in the test.
 */
describe('what a ledger row says about its own hold', () => {
  const transactions = () => request(ctx.http()).get('/v1/influencer/wallet/transactions').set(influencer());
  const rowFor = async (settlementId: string) =>
    (await transactions().expect(200)).body.items.find((item: any) => item.settlementId === settlementId);
  const releaseOf = (row: any) => new Date(row.releaseAt).getTime();
  const HOUR = 3600 * 1000;

  it('names the campaign the line came from, and puts a request against no campaign', async () => {
    const camp = await campaign({ brandPaid: true });
    const line = await ledgerRow(camp, { amount: 3000 });
    const asked = await ask({ amount: 500, currency: 'EGP', method: 'BANK_TRANSFER', iban: 'EG380019000500000000263180002' }).expect(201);

    expect(await rowFor(line.id)).toMatchObject({ campaignId: camp.id, kind: 'DEPOSIT' });
    const request_ = (await transactions().expect(200)).body.items.find((item: any) => item.withdrawalId === asked.body.id);
    expect(request_).toMatchObject({ campaignId: null, releaseAt: null });
  });

  it('moves the release with the campaign end, not with the day the line is read', async () => {
    const early = await campaign({ brandPaid: true, endsIn: -4 });
    const late = await campaign({ brandPaid: true, endsIn: -1 });
    const earlyLine = await ledgerRow(early, { amount: 3000 });
    const lateLine = await ledgerRow(late, { amount: 3000 });

    // Three days apart as campaigns, three days apart as releases, and the later one is still ahead of now.
    expect(releaseOf(await rowFor(lateLine.id)) - releaseOf(await rowFor(earlyLine.id))).toBe(3 * 24 * HOUR);
    expect(releaseOf(await rowFor(lateLine.id))).toBeGreaterThan(Date.now());
    expect(releaseOf(await rowFor(earlyLine.id))).toBeLessThan(Date.now());
  });

  it('uses the hours in force at the campaign’s end, not the ones in force now', async () => {
    // A longer period that took effect after the older campaign ended: it can only reach the newer line.
    // Pinned to a day boundary rather than to an offset from now. A campaign ends at the end of its day in
    // Cairo, so "50 hours ago" drifts across those ends as the clock passes midnight: at 00:26 Cairo on
    // 2026-12-14 it had slipped in front of the older campaign's end, both lines took the 120 hours, and this
    // test failed on main with 48h where it expected 96h. The end of the day before yesterday sits strictly
    // between the two campaign ends at every hour of the day, which is the only thing the test is about.
    await ctx.db.insert(schema.guaranteePeriods).values({ hours: 120, effectiveFrom: endOfDayOn('EG', dayFrom(-2)) });
    const old = await campaign({ brandPaid: true, endsIn: -3 });
    const recent = await campaign({ brandPaid: true, endsIn: -1 });
    const oldLine = await ledgerRow(old, { amount: 3000 });
    const recentLine = await ledgerRow(recent, { amount: 3000 });

    // Two days apart as campaign ends, and the newer line also carries 48 extra hours of hold.
    expect(releaseOf(await rowFor(recentLine.id)) - releaseOf(await rowFor(oldLine.id))).toBe(2 * 24 * HOUR + 48 * HOUR);
  });

  it('says nothing about a release on a campaign that has no end date', async () => {
    const open = await campaign({ brandPaid: true });
    await ctx.db.update(schema.campaigns).set({ endsOn: null }).where(eq(schema.campaigns.id, open.id));
    const line = await ledgerRow(open, { amount: 3000 });
    expect(await rowFor(line.id)).toMatchObject({ campaignId: open.id, releaseAt: null });
  });
});

/**
 * The destination rules on the request path, which are the ones that count: the screen's check is a
 * courtesy, and a request posted straight to the API never sees it. The sentences are the same ones the
 * screen shows, so a refusal reads the same to her whichever side caught it.
 */
describe('the destination a request is allowed to carry', () => {
  const iban = 'EG380019000500000000263180002';

  it('stores an IBAN as it was typed, upper case and without the spaces', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    const res = await ask({ amount: 500, currency: 'EGP', method: 'BANK_TRANSFER', iban: 'eg38 0019-0005 0000 0000 2631 80002' }).expect(201);
    expect(res.body.iban).toBe(iban);
  });

  it('refuses an IBAN of the wrong shape, and says what a complete one looks like', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    const res = await ask({ amount: 500, currency: 'EGP', method: 'BANK_TRANSFER', iban: 'EG1' }).expect(400);
    expect(res.body.issues[0]).toMatchObject({ path: ['iban'], message: 'رقم الآيبان مش كامل: حرفين الدولة، وبعدهم الأرقام، من غير مسافات.' });
  });

  it('refuses an IBAN whose check digits do not match, and sends her back to the bank', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    const res = await ask({ amount: 500, currency: 'EGP', method: 'BANK_TRANSFER', iban: 'EG380019000500000000263180003' }).expect(400);
    expect(res.body.issues[0]).toMatchObject({ path: ['iban'], message: 'رقم الآيبان مش متطابق، فيه خانة غلط. راجعيه من البنك.' });
  });

  it('stores a wallet phone in one local form, whichever way she typed it', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    for (const typed of ['+201012345678', '00201012345678', '201012345678', '0101 234 5678']) {
      const res = await ask({ amount: 500, currency: 'EGP', method: 'WALLET', walletProvider: 'VODAFONE_CASH', walletPhone: typed }).expect(201);
      expect(res.body.walletPhone).toBe('01012345678');
    }
  });

  it('refuses a wallet phone that is not an Egyptian mobile', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    const res = await ask({ amount: 500, currency: 'EGP', method: 'WALLET', walletProvider: 'VODAFONE_CASH', walletPhone: '0123456789' }).expect(400);
    expect(res.body.issues[0]).toMatchObject({ path: ['walletPhone'], message: 'رقم المحفظة لازم يكون موبايل مصري، زي 01012345678.' });
  });

  it('refuses an InstaPay handle that is not an address', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    const res = await ask({ amount: 500, currency: 'EGP', method: 'INSTAPAY', instapayAddress: 'maryam.instapay' }).expect(400);
    expect(res.body.issues[0]).toMatchObject({ path: ['instapayAddress'], message: 'عنوان إنستاباي بيتكتب بالشكل name@instapay.' });
  });

  it('answers the amount first, then the rail field, then the other rail', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    // A bad amount and a bad IBAN together: the amount is the first thing she is told about.
    const both = await ask({ amount: 0, currency: 'EGP', method: 'BANK_TRANSFER', iban: 'EG1' }).expect(400);
    expect(both.body.issues[0].path).toEqual(['amount']);
    // A bad InstaPay handle beside an IBAN: the handle is hers to fix first, the other rail comes after.
    const rails = await ask({ amount: 500, currency: 'EGP', method: 'INSTAPAY', instapayAddress: 'nope', iban }).expect(400);
    expect(rails.body.issues[0].path).toEqual(['instapayAddress']);
    expect(rails.body.issues[1].path).toEqual(['iban']);
  });
});

/**
 * The provider list left the influencer's withdraw screen on 11 December, so the API stops asking for it
 * and stops returning it. What is left of a destination is the rail and the number, which is also what
 * keeps one number from being offered back as two.
 */
describe('a destination after the provider list left the screen', () => {
  const destinations = () => request(ctx.http()).get('/v1/influencer/wallet/destinations').set(influencer());

  it('takes a wallet request with no provider, and never returns one', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    const asked = await ask({ amount: 500, currency: 'EGP', method: 'WALLET', walletPhone: '01012345678' }).expect(201);
    expect(asked.body).not.toHaveProperty('walletProvider');

    const queue = await request(ctx.http()).get('/v1/admin/withdrawals').set(admin()).expect(200);
    expect(queue.body.items[0]).not.toHaveProperty('walletProvider');
    const detail = await request(ctx.http()).get(`/v1/admin/withdrawals/${asked.body.id}`).set(admin()).expect(200);
    expect(detail.body).not.toHaveProperty('walletProvider');
    const saved = await destinations().expect(200);
    expect(saved.body.items[0]).not.toHaveProperty('walletProvider');
  });

  it('offers one number once, even when old rows recorded different providers against it', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    const first = await ask({ amount: 500, currency: 'EGP', method: 'WALLET', walletProvider: 'VODAFONE_CASH', walletPhone: '01012345678' }).expect(201);
    const second = await ask({ amount: 500, currency: 'EGP', method: 'WALLET', walletProvider: 'ORANGE_CASH', walletPhone: '01012345678' }).expect(201);
    // Both requests are hers and both are open, and the screen must not offer the same number twice.
    expect(first.body.id).not.toBe(second.body.id);
    const items = (await destinations().expect(200)).body.items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ method: 'WALLET', walletPhone: '01012345678' });
  });
});

/**
 * The constraint behind the request schema, proved at the table rather than through the route: the route
 * refuses a request with no destination before it reaches the database, so a row written straight into
 * the table is the only way to show the rule still holds there.
 */
describe('the destination constraint after the provider became free', () => {
  it('still refuses a wallet row with no phone, and accepts one with a phone and no provider', async () => {
    const [me] = await ctx.db.select().from(schema.influencers).where(eq(schema.influencers.id, seed.influencerProfileId));
    // The database refuses it, not the schema: this row never passes through the route.
    const refused = await ctx.db
      .insert(schema.withdrawals)
      .values({ influencerId: me.id, currency: 'EGP', amount: 500, method: 'WALLET', walletPhone: null, status: 'REQUESTED' })
      .then(() => null)
      .catch((error: unknown) => String((error as { cause?: { message?: string } }).cause?.message ?? error));
    expect(refused).toContain('destination_matches_method');
    const [row] = await ctx.db
      .insert(schema.withdrawals)
      .values({ influencerId: me.id, currency: 'EGP', amount: 500, method: 'WALLET', walletPhone: '01012345678', status: 'REQUESTED' })
      .returning();
    expect(row.walletPhone).toBe('01012345678');
    expect(row.walletProvider).toBeNull();
  });
});

describe('the payout methods she saved', () => {
  const iban = 'EG380019000500000000263180002';
  const instapay = 'ahmed.zidan@instapay';
  const methods = () => request(ctx.http()).get('/v1/influencer/wallet/payout-methods').set(influencer());
  const add = (body: Record<string, unknown>) =>
    request(ctx.http()).post('/v1/influencer/wallet/payout-methods').set(influencer()).send(body as never);
  const makeDefault = (id: string) =>
    request(ctx.http()).post(`/v1/influencer/wallet/payout-methods/${id}/default`).set(influencer());
  const remove = (id: string) =>
    request(ctx.http()).delete(`/v1/influencer/wallet/payout-methods/${id}`).set(influencer());

  it('makes the first saved method the default by itself, and shows it masked', async () => {
    const created = await add({ method: 'BANK_TRANSFER', iban, label: 'بنك مصر' }).expect(201);
    expect(created.body).toMatchObject({ method: 'BANK_TRANSFER', label: 'بنك مصر', isDefault: true });
    expect(created.body.display).not.toBe(iban);
    expect(created.body.display.endsWith('0002')).toBe(true);

    const list = await methods().expect(200);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0].id).toBe(created.body.id);
  });

  it('keeps exactly one default when another is chosen, and moves it with set-default', async () => {
    const bank = await add({ method: 'BANK_TRANSFER', iban }).expect(201);
    const wallet = await add({ method: 'INSTAPAY', instapayAddress: instapay }).expect(201);
    // Saving a second method does not steal the default from the first.
    expect(wallet.body.isDefault).toBe(false);

    const chosen = await makeDefault(wallet.body.id).expect(201);
    expect(chosen.body.isDefault).toBe(true);

    const rows = await ctx.db.select().from(schema.influencerPayoutMethods);
    expect(rows.filter((row) => row.isDefault)).toHaveLength(1);
    const list = await methods().expect(200);
    expect(list.body.items.map((item: any) => [item.id, item.isDefault])).toEqual([
      [wallet.body.id, true],
      [bank.body.id, false],
    ]);
  });

  it('takes the rail from the saved method, so a request names the method instead of retyping it', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    const saved = await add({ method: 'BANK_TRANSFER', iban }).expect(201);

    const asked = await ask({ amount: 500, currency: 'EGP', payoutMethodId: saved.body.id }).expect(201);
    expect(asked.body.method).toBe('BANK_TRANSFER');

    const [row] = await ctx.db.select().from(schema.withdrawals).where(eq(schema.withdrawals.id, asked.body.id));
    expect(row.iban).toBe(iban);
    expect(row.instapayAddress).toBeNull();
  });

  it('refuses a request that names a method and types a rail at the same time', async () => {
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });
    const saved = await add({ method: 'BANK_TRANSFER', iban }).expect(201);
    const res = await ask({ amount: 500, currency: 'EGP', payoutMethodId: saved.body.id, method: 'INSTAPAY', instapayAddress: instapay }).expect(400);
    // The refusal lands on the field she would have to clear, not on the saved id she chose.
    expect(res.body.issues[0].path).toEqual(['method']);
  });

  it('finds nothing for a method id that is not hers', async () => {
    const other = await ctx.db.insert(schema.influencers).values({ displayName: `payout-other-${Math.random().toString(36).slice(2, 8)}`, userId: ownerUserId }).returning();
    const [theirs] = await ctx.db
      .insert(schema.influencerPayoutMethods)
      .values({ influencerId: other[0].id, method: 'BANK_TRANSFER', iban, isDefault: true })
      .returning();
    await ledgerRow(await campaign({ brandPaid: true }), { amount: 3000 });

    await makeDefault(theirs.id).expect(404);
    await remove(theirs.id).expect(404);
    await ask({ amount: 500, currency: 'EGP', payoutMethodId: theirs.id }).expect(404);
    // And her own list never carries it.
    expect((await methods().expect(200)).body.items).toEqual([]);
  });

  it('leaves no default when the default is removed, rather than promoting another', async () => {
    const bank = await add({ method: 'BANK_TRANSFER', iban }).expect(201);
    await add({ method: 'INSTAPAY', instapayAddress: instapay }).expect(201);
    await remove(bank.body.id).expect(200);

    const list = await methods().expect(200);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0].isDefault).toBe(false);
  });
});
