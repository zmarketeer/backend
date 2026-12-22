import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * The money the dashboard draws, from what the platform stores rather than from budgets.
 *
 * GMV is what influencers were owed on settlements agreed in the window, collected is what brands paid on approved
 * receipts, and fees is the service fee on those receipts. Every figure is per currency: the platform prices in two,
 * and a single total would be an invented exchange rate.
 *
 * The commission question is not answered here. The payload names the basis it used and points at the card holding
 * the decision, because a second derivation beside the one that is actually charged would be a decision arriving as
 * an implementation detail.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

describe('the money report', () => {
  it('answers the three figures per currency, and names the commission basis it used', async () => {
    const res = await request(ctx.http()).get('/v1/admin/reports/money').set(admin());
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    expect(res.body.commissionBasis).toBe('RECEIPT_FEE');
    expect(res.body.commissionUndecidedIn).toBe('#528');
    expect(Array.isArray(res.body.items)).toBe(true);
    for (const row of res.body.items as { currency: string; gmv: number; collected: number; fees: number }[]) {
      expect(row.currency).toMatch(/^[A-Z]{3}$/);
      expect(row.gmv).toBeGreaterThanOrEqual(0);
      expect(row.fees).toBeLessThanOrEqual(row.collected);
    }
  });

  it('counts a settlement agreed inside the window and leaves out one agreed before it', async () => {
    // Two invitations: a settlement is unique per invitation and basis, so one row cannot carry both dates.
    const invitationRows = await ctx.db
      .select({ id: schema.invitations.id, campaignId: schema.invitations.campaignId, influencerId: schema.invitations.influencerId })
      .from(schema.invitations)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(eq(schema.campaigns.brandId, seed.brandId))
      .limit(2);
    expect(invitationRows.length).toBeGreaterThan(1);
    const invitation = invitationRows[0];
    const other = invitationRows[1];
    const now = new Date();
    await ctx.db.insert(schema.settlements).values({
      campaignId: invitation!.campaignId,
      invitationId: invitation!.id,
      influencerId: invitation!.influencerId,
      brandId: seed.brandId,
      currency: 'EGP',
      amount: 12_345,
      basis: 'OFFER_ACCEPTED',
      status: 'ACCRUED',
      agreedAt: new Date(now.getTime() - 86_400_000),
    } as never);
    await ctx.db.insert(schema.settlements).values({
      campaignId: other!.campaignId,
      invitationId: other!.id,
      influencerId: other!.influencerId,
      brandId: seed.brandId,
      currency: 'EGP',
      amount: 99_999,
      basis: 'OFFER_ACCEPTED',
      status: 'ACCRUED',
      agreedAt: new Date(now.getTime() - 90 * 86_400_000),
    } as never);

    const res = await request(ctx.http()).get('/v1/admin/reports/money?from=' + encodeURIComponent(new Date(now.getTime() - 30 * 86_400_000).toISOString()) + '&to=' + encodeURIComponent(new Date(now.getTime() + 86_400_000).toISOString())).set(admin());
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    const egp = (res.body.items as { currency: string; gmv: number }[]).find((row) => row.currency === 'EGP');
    expect(egp, JSON.stringify(res.body.items)).toBeDefined();
    // The row from 90 days ago is outside the window, so its amount is not in the figure.
    expect(egp!.gmv).toBeGreaterThanOrEqual(12_345);
    expect(egp!.gmv).toBeLessThan(12_345 + 99_999);
  });

  it('is refused to anyone who is not platform staff', async () => {
    const res = await request(ctx.http()).get('/v1/admin/reports/money').set({ Authorization: `Bearer ${seed.ownerToken}` });
    expect(res.status).toBe(403);
  });
});
