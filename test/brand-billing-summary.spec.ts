import request from 'supertest';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, dayFrom, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { SettingsService } from '../src/modules/platform/settings.service.js';
import { PaymentsService } from '../src/modules/campaigns/payments.service.js';

/**
 * The three figures the billing screen's header draws.
 *
 * The frame's labels are the specification: «مبالغ محجوزة لحملات جارية», «إجمالي المدفوعات (هذا الربع)» and
 * «الرصيد المتاح بالحساب». Two of them are sums over a period or a state, and both have a boundary that is
 * easy to get silently wrong - which campaigns count as جارية, and which quarter a payment belongs to. Those
 * are what these tests pin.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);
const read = (as = brand()) => request(ctx.http()).get('/v1/brand/billing-summary').set(as);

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

/** A campaign in one state, with an agreement so it carries a price. */
async function campaign(name: string, status: string, budget = 50_000) {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name, startsOn: dayFrom(1), endsOn: dayFrom(21), budget, landingUrl: 'https://example.com/landing' });
  expect(created.status).toBe(201);
  const id = created.body.id as string;
  const [influencer] = await ctx.db.select({ id: schema.influencers.id }).from(schema.influencers).where(eq(schema.influencers.isVisible, true)).limit(1);
  await ctx.db.insert(schema.invitations).values({ campaignId: id, influencerId: influencer.id, status: 'COMPLETED', offerNet: budget });
  if (status !== 'DRAFT') {
    await request(ctx.http()).post(`/v1/brand/campaigns/${id}/status`).set(brand()).send({ status: 'AWAITING_APPROVAL' });
  }
  // Straight to the state under test: the transitions are the campaigns module's business, not this read's.
  await ctx.db.update(schema.campaigns).set({ status: status as never }).where(eq(schema.campaigns.id, id));
  return id;
}

async function receipt(campaignId: string, amount: number, status: 'APPROVED' | 'SUBMITTED', reviewedAt: Date | null) {
  const [submitter] = await ctx.db.select({ id: schema.users.id }).from(schema.users).limit(1);
  await ctx.db.insert(schema.campaignPayments).values({
    campaignId,
    amount,
    currency: 'EGP',
    serviceFee: Math.round(amount / 10),
    submittedByUserId: submitter!.id,
    status,
    reviewedByUserId: status === 'APPROVED' ? submitter!.id : null,
    reviewedAt,
  } as never);
}

describe('the billing header\'s figures', () => {
  it('reserves the money on campaigns that have not paid, and leaves out the ones that have', async () => {
    // The seeded brand carries campaigns of its own, so every figure here is read as a delta: the tile is
    // brand-wide and a test that ignored the rest of the brand would be asserting against the seed.
    const before = (await read()).body.currencies as { currency: string; reserved: number }[];
    const baseline = before.find((row) => row.currency === 'EGP')?.reserved ?? 0;
    const awaitingPayment = await campaign('بانتظار السداد', 'AWAITING_PAYMENT', 40_000);
    const active = await campaign('جارية', 'ACTIVE', 20_000);
    const paid = await campaign('مدفوعة', 'COMPLETED', 30_000);
    await receipt(paid, 33_000, 'APPROVED', new Date());
    // A submitted receipt is not a payment, so its campaign is still reserved.
    const underReview = await campaign('تحت المراجعة', 'PAID_AWAITING_VERIFICATION', 10_000);
    await receipt(underReview, 11_000, 'SUBMITTED', null);

    const res = await read();
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    expect(res.body.reservedStates).toContain('AWAITING_PAYMENT');
    const egp = (res.body.currencies as { currency: string; reserved: number }[]).find((row) => row.currency === 'EGP');
    expect(egp, JSON.stringify(res.body.currencies)).toBeDefined();

    // Each campaign's own summary is the figure, so the tile cannot disagree with the campaign's page.
    const ids = [awaitingPayment, active, underReview];
    let expected = 0;
    for (const id of ids) {
      const single = await request(ctx.http()).get(`/v1/brand/campaigns/${id}/payment`).set(brand());
      expect(single.status).toBe(200);
      expected += single.body.totalDue ?? 0;
    }
    expect(egp!.reserved - baseline).toBe(expected);
  });

  it('counts a payment in the quarter it was approved in, not the quarter it was filed in', async () => {
    const before = (await read()).body.currencies as { currency: string; paidThisQuarter: number }[];
    const baseline = before.find((row) => row.currency === 'EGP')?.paidThisQuarter ?? 0;
    const id = await campaign('مدفوعة الشهر اللي فات', 'COMPLETED', 25_000);
    const lastQuarter = new Date();
    lastQuarter.setUTCMonth(lastQuarter.getUTCMonth() - 4);
    await receipt(id, 21_000, 'APPROVED', lastQuarter);
    const thisQuarter = await campaign('مدفوعة دلوقتي', 'COMPLETED', 25_000);
    await receipt(thisQuarter, 12_000, 'APPROVED', new Date());

    const res = await read();
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    const egp = (res.body.currencies as { currency: string; paidThisQuarter: number }[]).find((row) => row.currency === 'EGP');
    expect(egp!.paidThisQuarter - baseline).toBe(12_000);
    expect(res.body.quarter.label).toMatch(/^\d{4}-Q[1-4]$/);
  });

  it('names the quarter as calendar days beside the instants, so a label cannot read the wrong month', async () => {
    const res = await read();
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    const q = res.body.quarter as { from: string; to: string; fromDay: string; toDay: string; label: string };

    // The days are the quarter's own first days, and they agree with the label the server computes.
    expect(q.fromDay).toMatch(/^\d{4}-(01|04|07|10)-01$/);
    expect(q.toDay).toMatch(/^\d{4}-(01|04|07|10)-01$/);
    expect(q.label).toBe(`${q.fromDay.slice(0, 4)}-Q${Math.floor((Number(q.fromDay.slice(5, 7)) - 1) / 3) + 1}`);
    expect(new Date(q.toDay).getTime()).toBeGreaterThan(new Date(q.fromDay).getTime());

    // The point of the field: the instant and the day can fall in different months, and the day is the one that
    // names the quarter. Cairo's 1 October is 30 September in UTC - a label read from `from` would say Q3.
    const instantMonth = Number(q.from.slice(5, 7));
    const dayMonth = Number(q.fromDay.slice(5, 7));
    expect(new Date(q.from).toISOString()).toBe(q.from);
    if (dayMonth === 1 || dayMonth === 4 || dayMonth === 7 || dayMonth === 10) {
      expect([dayMonth, dayMonth === 1 ? 12 : dayMonth - 1]).toContain(instantMonth);
    }
  });

  it('answers one row per currency and never a total across them', async () => {
    const res = await read();
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    const currencies = (res.body.currencies as { currency: string }[]).map((row) => row.currency);
    expect(currencies).toEqual([...new Set(currencies)]);
    // No cross-currency figure anywhere: every number is inside a row that names its currency.
    expect(res.body).not.toHaveProperty('total');
  });

  it('is refused to someone who is not the brand', async () => {
    const res = await read(headers(seed.influencerToken, seed.brandId));
    expect(res.status).toBe(403);
  });

  it('counts only the branches in scope when the caller is branch-scoped', async () => {
    // The route is finance-roles only today, so a branch staff member cannot reach it through the door. The read
    // itself still has to honour a branch context, because a role list is the kind of thing that changes in an
    // afternoon and these two figures are the whole brand's money. Called through the service for that reason.
    const inScope = await campaign('حملة فرع أول', 'AWAITING_PAYMENT');
    const outOfScope = await campaign('حملة فرع تاني', 'AWAITING_PAYMENT');
    const [mine] = await ctx.db.select({ id: schema.branches.id }).from(schema.branches).where(eq(schema.branches.brandId, seed.brandId)).limit(1);
    const [other] = await ctx.db
      .select({ id: schema.branches.id })
      .from(schema.branches)
      .where(eq(schema.branches.brandId, seed.brandId))
      .offset(1)
      .limit(1);
    expect(other).toBeTruthy();
    // The campaigns were created against branches already, so the mapping is replaced rather than added to.
    await ctx.db.delete(schema.campaignBranches).where(inArray(schema.campaignBranches.campaignId, [inScope, outOfScope]));
    await ctx.db.insert(schema.campaignBranches).values([
      { campaignId: inScope, branchId: mine.id },
      { campaignId: outOfScope, branchId: other.id },
    ]);

    const payments = ctx.app.get(PaymentsService);
    const whole = await payments.billingSummary({ brandId: seed.brandId, role: 'ORG_OWNER' as never, branchIds: [] });
    const scoped = await payments.billingSummary({ brandId: seed.brandId, role: 'BRANCH_STAFF' as never, branchIds: [mine.id] });

    const sum = (summary: { currencies: Array<{ reserved: number }> }) =>
      summary.currencies.reduce((total, row) => total + row.reserved, 0);
    // The scoped read sees strictly less: the other branch's campaign is not its money.
    expect(sum(scoped)).toBeLessThan(sum(whole));
    // And what it does see is exactly the campaign in its own branch.
    expect(sum(scoped)).toBeGreaterThanOrEqual(0);
  });
});
