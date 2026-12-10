import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '../src/db/db.js';
import { CampaignsService } from '../src/modules/campaigns/campaigns.service.js';
import { SettlementsService, agreedAmount, isDelivered } from '../src/modules/campaigns/settlements.service.js';
import { CoveragesService } from '../src/modules/coverages/coverages.service.js';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';

/**
 * The settlement ledger: a row for what an agreement is worth, payable only when the work happened.
 *
 * The invitation's COMPLETED is the agreement axis and says nothing about delivery, so these cases pin
 * both halves: the amount is snapshotted when the agreement completes, and the row stays ACCRUED until
 * the execution axis shows a visit or approved content. A ceiling that can be crossed is not a ceiling,
 * so an agreement past the remaining budget is refused with the remaining figure.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let campaigns: CampaignsService;
let settlements: SettlementsService;
let coverages: CoveragesService;
let campaignId: string;

// One invitation per campaign and influencer, so each case clears the pair it is about rather than
// stacking rows the unique index would refuse.
const invitation = async (offerNet: number | null, extra: Partial<typeof schema.invitations.$inferInsert> = {}) => {
  await ctx.db
    .delete(schema.invitations)
    .where(and(eq(schema.invitations.campaignId, campaignId), eq(schema.invitations.influencerId, seed.influencerProfileId)));
  const [row] = await ctx.db
    .insert(schema.invitations)
    .values({ campaignId, influencerId: seed.influencerProfileId, status: 'PENDING', offerNet, ...extra })
    .returning();
  return row;
};

const rows = () => ctx.db.select().from(schema.settlements).where(eq(schema.settlements.campaignId, campaignId));

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 6);
  campaigns = ctx.app.get(CampaignsService);
  settlements = ctx.app.get(SettlementsService);
  coverages = ctx.app.get(CoveragesService);
  const [campaign] = await ctx.db
    .update(schema.campaigns)
    .set({ status: 'ACTIVE', budget: 1_000_000 })
    .where(eq(schema.campaigns.brandId, seed.brandId))
    .returning();
  campaignId = campaign.id;
}, 180000);
afterAll(async () => {
  await ctx.close();
});

describe('what an agreement is worth', () => {
  it('takes the approved counter when there is one, and the offer otherwise', () => {
    expect(agreedAmount({ offerNet: 4000, proposedNet: 5200, priceApprovedAt: new Date() })).toEqual({ amount: 5200, basis: 'COUNTER_APPROVED' });
    expect(agreedAmount({ offerNet: 4000, proposedNet: 5200, priceApprovedAt: null })).toEqual({ amount: 4000, basis: 'OFFER_ACCEPTED' });
    expect(agreedAmount({ offerNet: null, proposedNet: 5200, priceApprovedAt: null }), 'a request nobody approved is not owed').toBeNull();
  });

  it('counts only the execution states where the work happened', () => {
    expect(isDelivered('CHECKED_IN')).toBe(true);
    expect(isDelivered('CONTENT_APPROVED')).toBe(true);
    expect(isDelivered('NOT_BOOKED')).toBe(false);
    expect(isDelivered('BOOKED')).toBe(false);
  });
});

describe('accrual', () => {
  it('writes one accrued row when the influencer accepts the offer', async () => {
    const inv = await invitation(5000);
    await campaigns.acceptInvitation(inv.id);
    const [row] = (await rows()).filter((r) => r.invitationId === inv.id);
    expect(row).toBeTruthy();
    expect(row.status).toBe('ACCRUED');
    expect(row.amount).toBe(5000);
    expect(row.basis).toBe('OFFER_ACCEPTED');
    expect(row.currency).toBe('EGP');
  });

  it('writes nothing for a gift-only invitation', async () => {
    const inv = await invitation(null);
    await campaigns.acceptInvitation(inv.id);
    expect((await rows()).filter((r) => r.invitationId === inv.id)).toHaveLength(0);
  });

  it('refuses an agreement that would cross the remaining budget, and says what is left', async () => {
    const [campaign] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, campaignId));
    const committed = (await rows()).reduce((sum, r) => (r.status === 'VOID' ? sum : sum + r.amount), 0);
    const inv = await invitation((campaign.budget ?? 0) - committed + 1);
    await expect(campaigns.acceptInvitation(inv.id)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'SETTLEMENT_EXCEEDS_BUDGET', remaining: (campaign.budget ?? 0) - committed }),
    });
  });
});

describe('the payable gate', () => {
  it('moves an accrued row to payable once the work is recorded, and never past a paid row', async () => {
    const inv = await invitation(3000);
    await campaigns.acceptInvitation(inv.id);
    const moved = await settlements.markPayable(ctx.db as never, inv.id);
    expect(moved?.status).toBe('PAYABLE');
    expect(moved?.payableAt).toBeTruthy();
    expect(await settlements.markPayable(ctx.db as never, inv.id), 'already payable, nothing to move').toBeNull();
  });

  it('voids with a reason and refuses to void a paid row', async () => {
    const inv = await invitation(2000);
    await campaigns.acceptInvitation(inv.id);
    const voided = await settlements.void(ctx.db as never, inv.id, 'لم يحضر المؤثر الزيارة');
    expect(voided?.status).toBe('VOID');
    expect(voided?.voidReason).toBe('لم يحضر المؤثر الزيارة');
    await ctx.db
      .update(schema.settlements)
      .set({ status: 'PAID', paidAt: new Date(), paidAmount: 2000 })
      .where(and(eq(schema.settlements.invitationId, inv.id)));
    expect(await settlements.void(ctx.db as never, inv.id, 'بعد الدفع'), 'a paid row is not voidable').toBeNull();
  });
});


describe('the two reads', () => {
  it("serves the brand its own campaign's rows and totals", async () => {
    const inv = await invitation(4000);
    await campaigns.acceptInvitation(inv.id);
    const res = await request(ctx.http())
      .get(`/v1/brand/campaigns/${campaignId}/settlements`)
      .set(headers(seed.ownerToken, seed.brandId))
      .expect(200);
    const row = res.body.rows.find((r: any) => r.invitationId === inv.id);
    expect(row).toMatchObject({ amount: 4000, currency: 'EGP', status: 'ACCRUED', basis: 'OFFER_ACCEPTED' });
    expect(row.influencerName).toEqual(expect.any(String));
    expect(res.body.totals.committed).toBe(res.body.rows.filter((r: any) => r.status !== 'VOID').reduce((t: number, r: any) => t + r.amount, 0));
    expect(res.body.totals.remaining).toBe(res.body.budget - res.body.totals.committed);
  });

  it("answers 404 for another brand's campaign rather than its money", async () => {
    await request(ctx.http())
      .get(`/v1/brand/campaigns/${campaignId}/settlements`)
      .set(headers(seed.glowOwnerToken, seed.mixedCurrencyBrandId))
      .expect(404);
  });

  it('serves the platform the same ledger, and leaves a voided row out of what is committed', async () => {
    const inv = await invitation(2500);
    await campaigns.acceptInvitation(inv.id);
    const before = await request(ctx.http())
      .get(`/v1/admin/campaigns/${campaignId}/settlements`)
      .set({ Authorization: `Bearer ${seed.adminToken}` })
      .expect(200);
    const committed = before.body.totals.committed;
    await settlements.void(ctx.db as never, inv.id, 'لم يحضر المؤثر الزيارة');
    const after = await request(ctx.http())
      .get(`/v1/admin/campaigns/${campaignId}/settlements`)
      .set({ Authorization: `Bearer ${seed.adminToken}` })
      .expect(200);
    expect(after.body.totals.committed).toBe(committed - 2500);
    expect(after.body.rows.find((r: any) => r.invitationId === inv.id).status).toBe('VOID');
  });
});

/**
 * The money routes: one row, one payment, and a correction that is a new row rather than an edit.
 *
 * Every case drives the HTTP route an operator uses, because the guard is the route's job: a service
 * method that refuses the wrong state proves nothing about what the console can actually do.
 */
describe('the money routes', () => {
  const settle = async (offerNet: number, executionStatus: 'NOT_BOOKED' | 'CHECKED_IN' = 'NOT_BOOKED') => {
    const inv = await invitation(offerNet, { executionStatus });
    await campaigns.acceptInvitation(inv.id);
    const [row] = await ctx.db.select().from(schema.settlements).where(eq(schema.settlements.invitationId, inv.id));
    return { inv, row };
  };

  it('pays a payable row once, and a second payment is a conflict', async () => {
    const { row } = await settle(3000, 'CHECKED_IN');
    expect(row.status).toBe('PAYABLE');
    const paid = await request(ctx.http())
      .post(`/v1/admin/settlements/${row.id}/mark-paid`)
      .set({ Authorization: `Bearer ${seed.adminToken}` })
      .send({ paymentReference: 'TRX-1' })
      .expect(201);
    expect(paid.body).toMatchObject({ status: 'PAID', paymentReference: 'TRX-1' });
    expect(paid.body.paidAt).toEqual(expect.any(String));
    await request(ctx.http())
      .post(`/v1/admin/settlements/${row.id}/mark-paid`)
      .set({ Authorization: `Bearer ${seed.adminToken}` })
      .send({ paymentReference: 'TRX-2' })
      .expect(409);
  });

  it('refuses to pay an accrued row: money that is not payable is not paid', async () => {
    const { row } = await settle(3000, 'NOT_BOOKED');
    expect(row.status).toBe('ACCRUED');
    const refused = await request(ctx.http())
      .post(`/v1/admin/settlements/${row.id}/mark-paid`)
      .set({ Authorization: `Bearer ${seed.adminToken}` })
      .send({ paymentReference: null })
      .expect(409);
    expect(refused.body.code).toBe('SETTLEMENT_NOT_PAYABLE');
    const [after] = await ctx.db.select().from(schema.settlements).where(eq(schema.settlements.id, row.id));
    expect(after.status).toBe('ACCRUED');
  });

  it('voids a row with its reason, and refuses to void one that is already paid', async () => {
    const { row } = await settle(2200, 'CHECKED_IN');
    const voided = await request(ctx.http())
      .post(`/v1/admin/settlements/${row.id}/void`)
      .set({ Authorization: `Bearer ${seed.adminToken}` })
      .send({ reason: 'الزيارة لم تحدث' })
      .expect(201);
    expect(voided.body).toMatchObject({ status: 'VOID', voidReason: 'الزيارة لم تحدث' });
    expect(voided.body.voidedAt).toEqual(expect.any(String));

    const { row: paidRow } = await settle(2600, 'CHECKED_IN');
    await request(ctx.http())
      .post(`/v1/admin/settlements/${paidRow.id}/mark-paid`)
      .set({ Authorization: `Bearer ${seed.adminToken}` })
      .send({ paymentReference: 'TRX-3' })
      .expect(201);
    const refused = await request(ctx.http())
      .post(`/v1/admin/settlements/${paidRow.id}/void`)
      .set({ Authorization: `Bearer ${seed.adminToken}` })
      .send({ reason: 'خطأ' })
      .expect(409);
    expect(refused.body.code).toBe('SETTLEMENT_NOT_VOIDABLE');
  });

  it('releases the money when the last coverage is approved, in one transaction', async () => {
    const inv = await invitation(4200, { executionStatus: 'CONTENT_SUBMITTED' });
    await campaigns.acceptInvitation(inv.id);
    const [accrued] = await ctx.db.select().from(schema.settlements).where(eq(schema.settlements.invitationId, inv.id));
    expect(accrued.status).toBe('ACCRUED');
    const [coverage] = await ctx.db
      .insert(schema.coverages)
      .values({ invitationId: inv.id, platform: 'INSTAGRAM', format: 'POST', deliverableKey: 'POST', url: 'https://example.com/post/1' })
      .returning();
    const [reviewer] = await ctx.db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.email, 'admin@zmarketeer.com'));
    await coverages.reviewAsPlatform(coverage.id, { status: 'APPROVED' }, reviewer.id);
    const [invitationAfter] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, inv.id));
    const [settlementAfter] = await ctx.db.select().from(schema.settlements).where(eq(schema.settlements.id, accrued.id));
    expect(invitationAfter.executionStatus).toBe('CONTENT_APPROVED');
    expect(settlementAfter.status).toBe('PAYABLE');
    expect(settlementAfter.payableAt).toBeInstanceOf(Date);
  });
});
