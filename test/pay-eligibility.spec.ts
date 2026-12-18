import request from 'supertest';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import type { InvitationDeliverable } from '../src/db/schema/core.js';

/**
 * The gate before money moves.
 *
 * A stored `PAYABLE` is a claim, not a fact. These fixtures are built to look historical on purpose - a
 * settlement written as payable while the coverage behind it was rejected - because that is the shape no other
 * spec in this suite creates: every other fixture goes through the transition that would have refused it.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let influencerIds: string[];
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 12);
  influencerIds = (await ctx.db.select({ id: schema.influencers.id }).from(schema.influencers).limit(12)).map((row) => row.id);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

let next = 0;
const newCampaign = async (budget = 100_000) => {
  const [campaign] = await ctx.db
    .insert(schema.campaigns)
    .values({ brandId: seed.brandId, name: `gate ${Math.random()}`, status: 'ACTIVE', currency: 'EGP', budget })
    .returning();
  return campaign;
};

/** A settlement row written directly, the way history would hold it: no transition, just a stored status. */
const historicalRow = async (campaignId: string, status: 'PAYABLE' | 'ACCRUED', amount: number, deliverables?: InvitationDeliverable[]) => {
  const influencerId = influencerIds[next++ % influencerIds.length];
  const [invitation] = await ctx.db
    .insert(schema.invitations)
    .values({ campaignId, influencerId, status: 'COMPLETED', offerNet: amount, executionStatus: 'CONTENT_APPROVED', ...(deliverables ? { deliverables } : {}) })
    .returning();
  const [row] = await ctx.db
    .insert(schema.settlements)
    .values({
      campaignId,
      invitationId: invitation.id,
      influencerId,
      brandId: seed.brandId,
      currency: 'EGP',
      amount,
      basis: 'OFFER_ACCEPTED',
      status,
      ...(status === 'PAYABLE' ? { payableAt: new Date() } : {}),
    })
    .returning();
  return { invitation, row, influencerId };
};

const coverage = async (invitationId: string, status: 'APPROVED' | 'REJECTED' | 'PENDING', deliverableKey = 'INSTAGRAM:POST') => {
  const [row] = await ctx.db
    .insert(schema.coverages)
    .values({ invitationId, platform: 'INSTAGRAM', format: 'POST', deliverableKey, status, url: 'https://example.com/p', reviewedAt: status === 'PENDING' ? null : new Date() })
    .returning();
  return row;
};

const markPaid = (id: string) => request(ctx.http()).post(`/v1/admin/settlements/${id}/mark-paid`).set(admin()).send({ paymentReference: 'T-1' });

describe('the pay gate', () => {
  it('refuses a stored PAYABLE whose coverage was rejected, leaves the row alone, and writes the refusal', async () => {
    const campaign = await newCampaign();
    const { invitation, row } = await historicalRow(campaign.id, 'PAYABLE', 10_000);
    await coverage(invitation.id, 'REJECTED');

    const refused = await markPaid(row.id);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('COVERAGE_NOT_APPROVED');
    // A sentence a person can act on, not a code: it names the state and the date.
    expect(refused.body.message).toContain('REJECTED');

    const [after] = await ctx.db.select().from(schema.settlements).where(eq(schema.settlements.id, row.id));
    expect(after.status).toBe('PAYABLE');
    expect(after.paidAmount).toBe(0);
    expect(after.paidAt).toBeNull();

    const [audit] = await ctx.db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.action, 'SETTLEMENT_PAY_REFUSED'), eq(schema.auditEvents.subjectId, row.id)));
    expect(audit.metadata).toMatchObject({ reason: 'COVERAGE_NOT_APPROVED', invitationId: invitation.id, campaignId: campaign.id });
  });

  it('refuses a stored PAYABLE with no coverage at all', async () => {
    const campaign = await newCampaign();
    const { row } = await historicalRow(campaign.id, 'PAYABLE', 10_000);
    const refused = await markPaid(row.id);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('COVERAGE_NOT_APPROVED');
  });

  it('pays a row whose coverage is approved, so the gate does not stand in the normal path', async () => {
    const campaign = await newCampaign();
    const { invitation, row } = await historicalRow(campaign.id, 'PAYABLE', 10_000);
    await coverage(invitation.id, 'APPROVED');

    const paid = await markPaid(row.id);
    expect(paid.status).toBe(201);
    const [after] = await ctx.db.select().from(schema.settlements).where(eq(schema.settlements.id, row.id));
    expect(after.status).toBe('PAID');
    expect(after.paidAmount).toBe(10_000);
  });

  it('refuses a row whose amount is not the one the agreement produces', async () => {
    const campaign = await newCampaign();
    const { invitation, row } = await historicalRow(campaign.id, 'PAYABLE', 10_000);
    await coverage(invitation.id, 'APPROVED');
    // The agreement's own number moves under the row, which is the shape a stale amount has.
    await ctx.db.update(schema.invitations).set({ offerNet: 8_000 }).where(eq(schema.invitations.id, invitation.id));

    const refused = await markPaid(row.id);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('AMOUNT_DOES_NOT_MATCH');
    expect(refused.body.message).toContain('10000');
    expect(refused.body.message).toContain('8000');
  });

  it('refuses when the invitation names two deliverables and only one was approved', async () => {
    const campaign = await newCampaign();
    const { invitation, row } = await historicalRow(campaign.id, 'PAYABLE', 10_000, [
      { key: 'INSTAGRAM:POST', platform: 'INSTAGRAM', format: 'POST', quantity: 1 },
      { key: 'TIKTOK:VIDEO', platform: 'TIKTOK', format: 'VIDEO', quantity: 1 },
    ]);
    await coverage(invitation.id, 'APPROVED', 'INSTAGRAM:POST');
    await coverage(invitation.id, 'REJECTED', 'TIKTOK:VIDEO');

    const refused = await markPaid(row.id);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('COVERAGE_NOT_APPROVED');
    expect(refused.body.message).toContain('TIKTOK:VIDEO');
  });

  it('pays against the newest coverage, not a superseded approval', async () => {
    const campaign = await newCampaign();
    const { invitation, row } = await historicalRow(campaign.id, 'PAYABLE', 10_000);
    const approved = await coverage(invitation.id, 'APPROVED');
    // A resubmission that was rejected replaces the approval: the newest row is the decision.
    await ctx.db.insert(schema.coverages).values({
      invitationId: invitation.id,
      platform: 'INSTAGRAM',
      format: 'POST',
      deliverableKey: 'INSTAGRAM:POST',
      status: 'REJECTED',
      url: 'https://example.com/p2',
      supersedesId: approved.id,
      reviewedAt: new Date(),
    });

    const refused = await markPaid(row.id);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('COVERAGE_NOT_APPROVED');
  });

  it('refuses an accrued row outright, as it always did', async () => {
    const campaign = await newCampaign();
    const { invitation, row } = await historicalRow(campaign.id, 'ACCRUED', 10_000);
    await coverage(invitation.id, 'APPROVED');
    // The admin route refuses a non-payable row by name, which is the answer it has always given.
    const res = await markPaid(row.id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('SETTLEMENT_NOT_PAYABLE');
  });
});
