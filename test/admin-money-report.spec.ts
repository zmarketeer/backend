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

  it('counts a receipt approved inside the window and leaves out one approved after it, whatever their filing dates', async () => {
    // The boundary this test exists for: the figure follows the approval, not the submission. A receipt filed before
    // the window and approved inside it is collected in this window; one filed inside it and approved after it closed
    // is not collected yet. Bucketing by `submitted_at` would swap the two, and bucketing by `verified_at` would move
    // both to the day someone checked the transfer. The window sits far enough back that nothing seeded lands in it,
    // so the figures are exactly these two rows.
    const campaigns = await ctx.db
      .select({ id: schema.campaigns.id })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.brandId, seed.brandId))
      .limit(2);
    expect(campaigns.length).toBeGreaterThan(1);
    const [submitter] = await ctx.db.select({ id: schema.users.id }).from(schema.users).limit(1);
    const day = 86_400_000;
    const now = Date.now();
    const from = new Date(now - 200 * day);
    const to = new Date(now - 190 * day);

    await ctx.db.insert(schema.campaignPayments).values({
      campaignId: campaigns[0]!.id,
      amount: 5_000,
      currency: 'EGP',
      serviceFee: 500,
      submittedByUserId: submitter!.id,
      submittedAt: new Date(now - 205 * day), // filed before the window
      verifiedByUserId: submitter!.id,
      verifiedAt: new Date(now - 204 * day), // checked before the window
      reviewedByUserId: submitter!.id,
      reviewedAt: new Date(now - 195 * day), // approved inside it
      status: 'APPROVED',
    } as never);
    await ctx.db.insert(schema.campaignPayments).values({
      campaignId: campaigns[1]!.id,
      amount: 70_000,
      currency: 'EGP',
      serviceFee: 7_000,
      submittedByUserId: submitter!.id,
      submittedAt: new Date(now - 195 * day), // filed inside the window
      verifiedByUserId: submitter!.id,
      verifiedAt: new Date(now - 192 * day),
      reviewedByUserId: submitter!.id,
      reviewedAt: new Date(now - 2 * day), // approved after it closed
      status: 'APPROVED',
    } as never);

    const res = await request(ctx.http())
      .get('/v1/admin/reports/money?from=' + encodeURIComponent(from.toISOString()) + '&to=' + encodeURIComponent(to.toISOString()))
      .set(admin());
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    const egp = (res.body.items as { currency: string; collected: number; fees: number; receipts: number }[]).find(
      (row) => row.currency === 'EGP',
    );
    expect(egp, JSON.stringify(res.body.items)).toBeDefined();
    expect(egp!.collected).toBe(5_000);
    expect(egp!.fees).toBe(500);
    expect(egp!.receipts).toBe(1);
  });

  it('is refused to anyone who is not platform staff', async () => {
    const res = await request(ctx.http()).get('/v1/admin/reports/money').set({ Authorization: `Bearer ${seed.ownerToken}` });
    expect(res.status).toBe(403);
  });
});
