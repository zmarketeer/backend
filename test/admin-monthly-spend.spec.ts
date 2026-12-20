import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { schema } from '../src/db/db.js';
import { AdminOpsService } from '../src/modules/platform/admin-ops.service.js';
import { createSeededTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * The dashboard's monthly spend is money, so it is returned per currency and never added up across them.
 *
 * The platform has EGP and SAR clients. One number summing both would be a figure that is not money, and no
 * exchange rate is implied anywhere in this product. So the tile gets a list, largest first, and the console
 * shows the first entry as the primary figure with the others named beside it.
 *
 * The month is read in the operating zone: at 00:30 Cairo on the first, the UTC month is still the last one, and
 * a "this month" total taken from UTC would report the previous month's money for those two hours. The clock is
 * passed in rather than faked, so each case states the instant it is about.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let ops: AdminOpsService;

beforeAll(async () => {
  ({ ctx: ctx, seed: seed } = await createSeededTestApp());
  ops = ctx.app.get(AdminOpsService);
}, 240000);

afterAll(async () => {
  await ctx.close();
});

/** A settlement row of the given currency, created at the given instant. */
async function settlement(currency: string, amount: number, createdAt: Date, status: 'ACCRUED' | 'PAID' | 'VOID' = 'ACCRUED') {
  const [campaign] = await ctx.db
    .insert(schema.campaigns)
    .values({
      brandId: seed.brandId,
      name: `spend-${Math.random().toString(36).slice(2, 8)}`,
      currency,
      budget: 10_000,
      status: 'ACTIVE',
      startsOn: '2026-12-01',
      endsOn: '2026-12-31',
    })
    .returning({ id: schema.campaigns.id });
  const [invitation] = await ctx.db
    .insert(schema.invitations)
    .values({ campaignId: campaign.id, influencerId: seed.influencerProfileId, status: 'COMPLETED', offerNet: amount, executionStatus: 'NOT_BOOKED' })
    .returning({ id: schema.invitations.id });
  await ctx.db.insert(schema.settlements).values({
    campaignId: campaign.id,
    invitationId: invitation.id,
    influencerId: seed.influencerProfileId,
    brandId: seed.brandId,
    currency,
    amount,
    paidAmount: status === 'PAID' ? amount : 0,
    basis: 'OFFER_ACCEPTED',
    status,
    createdAt,
  });
}

const of = (list: { currency: string; amount: number }[], currency: string) => list.find((row) => row.currency === currency);

describe('the platform monthly spend', () => {
  it('returns one figure per currency, largest first, and counts only this month', async () => {
    const at = new Date('2026-12-20T10:00:00Z');
    await settlement('EGP', 30_000, new Date('2026-12-05T10:00:00Z'));
    await settlement('SAR', 5_000, new Date('2026-12-10T10:00:00Z'));
    // Last month: it belongs to November's figure, not this one.
    await settlement('EGP', 99_999, new Date('2026-11-30T10:00:00Z'));

    const spend = await ops.monthlySpend(at);
    expect(of(spend, 'EGP')?.amount).toBe(30_000);
    expect(of(spend, 'SAR')?.amount).toBe(5_000);
    // Largest first, so the console's primary figure is the first entry and there is no second field that could
    // disagree with the list.
    const order = spend.map((row) => row.currency);
    expect(order.indexOf('EGP')).toBeLessThan(order.indexOf('SAR'));
  });

  it('counts the month on the operating zone, so the first hours of the month are the new month', async () => {
    // 00:30 on 1 December in Cairo is 22:30 on 30 November in UTC: the UTC month is still November.
    const at = new Date('2026-11-30T22:30:00Z');
    await settlement('AED', 7_000, new Date('2026-12-01T00:10:00+02:00'));
    const spend = await ops.monthlySpend(at);
    // Read from the UTC month this row would be missing, because its instant is still November there.
    expect(of(spend, 'AED')?.amount).toBe(7_000);
  });

  it('leaves void rows out, so the tile is what clients were billed and not what was cancelled', async () => {
    const at = new Date('2026-12-20T10:00:00Z');
    await settlement('USD', 40_000, new Date('2026-12-15T10:00:00Z'), 'VOID');
    const spend = await ops.monthlySpend(at);
    expect(of(spend, 'USD')).toBeUndefined();
  });

  it('is on the stats endpoint the tiles read, as a list rather than a single number', async () => {
    const res = await request(ctx.http()).get('/v1/admin/stats').set({ Authorization: `Bearer ${seed.adminToken}` });
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.monthlySpend)).toBe(true);
    for (const row of res.body.monthlySpend as { currency: string; amount: number; paid: number }[]) {
      expect(row.currency).toHaveLength(3);
      expect(typeof row.amount).toBe('number');
      expect(typeof row.paid).toBe('number');
    }
  });
});
