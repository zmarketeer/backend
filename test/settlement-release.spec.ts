import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '../src/db/db.js';
import { CampaignsService } from '../src/modules/campaigns/campaigns.service.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * The two money moves after a payment: a reversal when a paid row has to be undone, and the release row
 * when a campaign closes. Both are arithmetic on rows that already exist, so each case builds the rows it
 * needs and then reads the answer through the real routes.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let campaigns: CampaignsService;
let adminUserId: string;
let influencerIds: string[];
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

const newCampaign = async (budget: number) => {
  const [campaign] = await ctx.db
    .insert(schema.campaigns)
    .values({ brandId: seed.brandId, name: `release ${Math.random()}`, status: 'ACTIVE', currency: 'EGP', budget })
    .returning();
  return campaign;
};

let next = 0;
const settlement = async (campaignId: string, status: 'ACCRUED' | 'PAYABLE' | 'PAID', amount: number) => {
  const influencerId = influencerIds[next++ % influencerIds.length];
  const [invitation] = await ctx.db
    .insert(schema.invitations)
    .values({ campaignId, influencerId, status: 'COMPLETED', offerNet: amount })
    .returning();
  // A row that is payable or paid was made payable by an approved coverage, so the fixture carries one: the pay
  // gate derives eligibility from the data, and a fixture without it is a row the product could not have written.
  if (status !== 'ACCRUED') {
    await ctx.db
      .insert(schema.coverages)
      .values({ invitationId: invitation.id, platform: 'INSTAGRAM', format: 'POST', deliverableKey: 'INSTAGRAM:POST', status: 'APPROVED', url: 'https://example.com/p', reviewedAt: new Date() });
  }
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
      ...(status !== 'ACCRUED' ? { payableAt: new Date() } : {}),
      // A PAID row records how much was paid, and the table refuses a PAID row that records nothing.
      ...(status === 'PAID' ? { paidAt: new Date(), paidByUserId: adminUserId, paymentReference: 'R-1', paidAmount: amount } : {}),
    })
    .returning();
  return row;
};

const coverageFor = async (invitationId: string, status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'REVISION_REQUESTED') => {
  const [row] = await ctx.db
    .insert(schema.coverages)
    .values({ invitationId, platform: 'INSTAGRAM', format: 'POST', deliverableKey: 'INSTAGRAM:POST', status, url: 'https://example.com/post' })
    .returning();
  return row;
};

const approvedPayment = async (campaignId: string, budget: number) => {
  const [payment] = await ctx.db
    .insert(schema.campaignPayments)
    .values({
      campaignId,
      amount: budget + Math.round(budget * 0.1),
      budget,
      currency: 'EGP',
      feeRateBp: 1000,
      receiptKey: 'k',
      submittedByUserId: adminUserId,
      status: 'APPROVED',
    })
    .returning();
  return payment;
};

const ledger = async (campaignId: string) => (await request(ctx.http()).get(`/v1/admin/campaigns/${campaignId}/settlements`).set(admin())).body;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 6);
  campaigns = ctx.app.get(CampaignsService);
  const [user] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'admin@zmarketeer.com'));
  adminUserId = user.id;
  influencerIds = (await ctx.db.select({ id: schema.influencers.id }).from(schema.influencers)).map((row) => row.id);
}, 180000);
afterAll(async () => {
  await ctx.close();
});

describe('reversing a payment', () => {
  it('leaves the paid row as it was and owes the amount again on a new row', async () => {
    const campaign = await newCampaign(100_000);
    const paid = await settlement(campaign.id, 'PAID', 8_500);
    const before = await ledger(campaign.id);
    expect(before.totals).toMatchObject({ committed: 8_500, paid: 8_500, payable: 0 });

    const res = await request(ctx.http()).post(`/v1/admin/settlements/${paid.id}/reverse`).set(admin()).send({ reason: 'wrong account' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: 'PAYABLE', amount: 8_500, reversalOfId: paid.id, invitationId: paid.invitationId });

    const [original] = await ctx.db.select().from(schema.settlements).where(eq(schema.settlements.id, paid.id));
    expect(original.status).toBe('PAID');
    expect(original.amount).toBe(8_500);
    expect(original.paidAt?.getTime()).toBe(paid.paidAt?.getTime());

    const after = await ledger(campaign.id);
    // Committed does not move, paid falls by the amount, and the amount is owed again.
    expect(after.totals).toMatchObject({ committed: 8_500, paid: 0, payable: 8_500, remaining: 91_500 });
    // The ledger shows the original payment and the reversal, not one row that quietly changed.
    expect(after.rows).toHaveLength(2);

    const [audit] = await ctx.db.select().from(schema.auditEvents).where(and(eq(schema.auditEvents.action, 'SETTLEMENT_REVERSED'), eq(schema.auditEvents.subjectId, res.body.id)));
    expect(audit.metadata).toMatchObject({ reason: 'wrong account', reversalOfId: paid.id });
  });

  it('reverses a payment once, refuses a row that is not paid, and wants a reason', async () => {
    const campaign = await newCampaign(100_000);
    const paid = await settlement(campaign.id, 'PAID', 1_000);
    const payable = await settlement(campaign.id, 'PAYABLE', 1_000);
    const reverse = (id: string, body: object) => request(ctx.http()).post(`/v1/admin/settlements/${id}/reverse`).set(admin()).send(body);

    expect((await reverse(paid.id, {})).status).toBe(400);
    expect((await reverse(payable.id, { reason: 'x' })).status).toBe(409);
    expect((await reverse('00000000-0000-4000-8000-000000000000', { reason: 'x' })).status).toBe(404);
    expect((await reverse(paid.id, { reason: 'first' })).status).toBe(201);
    const again = await reverse(paid.id, { reason: 'second' });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('SETTLEMENT_ALREADY_REVERSED');
    expect((await ledger(campaign.id)).rows).toHaveLength(3);
  });

  it('can be paid again, and the reversal row is never voided', async () => {
    const campaign = await newCampaign(100_000);
    const paid = await settlement(campaign.id, 'PAID', 2_000);
    const reversal = (await request(ctx.http()).post(`/v1/admin/settlements/${paid.id}/reverse`).set(admin()).send({ reason: 'bounced' })).body;

    const voided = await request(ctx.http()).post(`/v1/admin/settlements/${reversal.id}/void`).set(admin()).send({ reason: 'oops' });
    expect(voided.status).toBe(409);
    expect((await ledger(campaign.id)).totals).toMatchObject({ paid: 0, payable: 2_000 });

    const repaid = await request(ctx.http()).post(`/v1/admin/settlements/${reversal.id}/mark-paid`).set(admin()).send({ paymentReference: 'R-2' });
    expect(repaid.status).toBe(201);
    expect((await ledger(campaign.id)).totals).toMatchObject({ committed: 2_000, paid: 2_000, payable: 0 });
  });
});

describe('the release row at close', () => {
  const expected = { settled: 50_000, feePaid: 10_000, feeOnSettled: 5_000, feeDifference: 5_000, unusedBudget: 40_000, released: 45_000, accruedAtClose: 10_000 };

  it('returns the unused budget and the fee on what never settled, written when the platform closes the campaign', async () => {
    const campaign = await newCampaign(100_000);
    const payment = await approvedPayment(campaign.id, 100_000);
    await settlement(campaign.id, 'PAID', 30_000);
    await settlement(campaign.id, 'PAYABLE', 20_000);
    const accrued = await settlement(campaign.id, 'ACCRUED', 10_000);
    // An accrued row is kept at close only when the work was submitted, so this one carries a coverage that
    // is still waiting on a decision. A row with no coverage at all goes back to the brand instead.
    await coverageFor(accrued.invitationId, 'PENDING');

    await campaigns.adminTransition(campaign.id, 'COMPLETED');

    const [release] = await ctx.db.select().from(schema.campaignReleases).where(eq(schema.campaignReleases.campaignId, campaign.id));
    expect(release).toMatchObject({ ...expected, paymentId: payment.id, budget: 100_000, feeRateBp: 1000, currency: 'EGP', closedPath: 'ADMIN_COMPLETED' });
    const read = await ledger(campaign.id);
    expect(read.release).toMatchObject(expected);
    const [audit] = await ctx.db.select().from(schema.auditEvents).where(and(eq(schema.auditEvents.action, 'CAMPAIGN_RELEASE_RECORDED'), eq(schema.auditEvents.subjectId, campaign.id)));
    expect(audit.toValue).toMatchObject({ released: 45_000, currency: 'EGP' });
  });

  it('is not moved by editing the campaign budget after the payment, and is the same when the brand closes it', async () => {
    const campaign = await newCampaign(100_000);
    await approvedPayment(campaign.id, 100_000);
    await settlement(campaign.id, 'PAID', 30_000);
    await settlement(campaign.id, 'PAYABLE', 20_000);
    const accrued = await settlement(campaign.id, 'ACCRUED', 10_000);
    await coverageFor(accrued.invitationId, 'PENDING');
    // The brand edits the budget after paying. The stored payment, not the campaign, is what is netted.
    await ctx.db.update(schema.campaigns).set({ budget: 5 }).where(eq(schema.campaigns.id, campaign.id));

    await campaigns.transition({ brandId: seed.brandId, role: 'ORG_OWNER', branchIds: [] } as never, campaign.id, 'COMPLETED');

    const [release] = await ctx.db.select().from(schema.campaignReleases).where(eq(schema.campaignReleases.campaignId, campaign.id));
    expect(release).toMatchObject({ ...expected, closedPath: 'BRAND_COMPLETED' });
    const [payment] = await ctx.db.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.campaignId, campaign.id));
    expect(payment).toMatchObject({ amount: 110_000, budget: 100_000 });
  });

  it('releases on cancellation too, and says which door closed the campaign', async () => {
    const campaign = await newCampaign(100_000);
    await approvedPayment(campaign.id, 100_000);
    await settlement(campaign.id, 'PAYABLE', 20_000);
    await campaigns.adminTransition(campaign.id, 'CANCELED');
    const [release] = await ctx.db.select().from(schema.campaignReleases).where(eq(schema.campaignReleases.campaignId, campaign.id));
    // Money that was paid in and never committed is visible on the cancellation, not only on a clean close.
    expect(release).toMatchObject({ settled: 20_000, feePaid: 10_000, feeOnSettled: 2_000, unusedBudget: 80_000, feeDifference: 8_000, released: 88_000, closedPath: 'ADMIN_CANCELED' });
  });

  it('closes once: a closed campaign cannot be reopened, so a release row is never edited in place', async () => {
    const campaign = await newCampaign(100_000);
    await approvedPayment(campaign.id, 100_000);
    await settlement(campaign.id, 'PAYABLE', 20_000);
    await campaigns.adminTransition(campaign.id, 'COMPLETED');
    const before = await ctx.db.select().from(schema.campaignReleases).where(eq(schema.campaignReleases.campaignId, campaign.id));
    await expect(campaigns.adminTransition(campaign.id, 'ACTIVE')).rejects.toThrow();
    await expect(campaigns.adminTransition(campaign.id, 'CANCELED')).rejects.toThrow();
    const after = await ctx.db.select().from(schema.campaignReleases).where(eq(schema.campaignReleases.campaignId, campaign.id));
    expect(after).toEqual(before);
  });

  it('says in words why a payment with no stored budget has no release row', async () => {
    const campaign = await newCampaign(100_000);
    await ctx.db.insert(schema.campaignPayments).values({
      campaignId: campaign.id, amount: 110_000, budget: null, currency: 'EGP', feeRateBp: 1000, receiptKey: 'k2', submittedByUserId: adminUserId, status: 'APPROVED',
    });
    await settlement(campaign.id, 'PAYABLE', 20_000);
    await campaigns.adminTransition(campaign.id, 'COMPLETED');
    expect(await ctx.db.select().from(schema.campaignReleases).where(eq(schema.campaignReleases.campaignId, campaign.id))).toHaveLength(0);
    const [audit] = await ctx.db.select().from(schema.auditEvents).where(and(eq(schema.auditEvents.action, 'CAMPAIGN_RELEASE_SKIPPED'), eq(schema.auditEvents.subjectId, campaign.id)));
    expect((audit.toValue as { message: string }).message).toContain('cannot be split into budget and fee');
  });

  it('writes nothing for a campaign that never paid in, and says so rather than releasing zero', async () => {
    const campaign = await newCampaign(100_000);
    await settlement(campaign.id, 'PAYABLE', 20_000);
    await campaigns.adminTransition(campaign.id, 'COMPLETED');
    expect(await ctx.db.select().from(schema.campaignReleases).where(eq(schema.campaignReleases.campaignId, campaign.id))).toHaveLength(0);
    expect((await ledger(campaign.id)).release).toBeNull();
  });
});

describe('an accrued row when the campaign closes', () => {
  const auditFor = async (action: string, subjectId: string) => {
    const [row] = await ctx.db.select().from(schema.auditEvents).where(and(eq(schema.auditEvents.action, action), eq(schema.auditEvents.subjectId, subjectId)));
    return row;
  };

  it('gives back the money for an agreement nobody ever submitted work for, and voids the row so it can never be paid', async () => {
    const campaign = await newCampaign(100_000);
    await approvedPayment(campaign.id, 100_000);
    await settlement(campaign.id, 'PAYABLE', 20_000);
    const never = await settlement(campaign.id, 'ACCRUED', 10_000);

    await campaigns.adminTransition(campaign.id, 'COMPLETED');

    // 20,000 settled + 2,000 fee on it, and the 10,000 accrued row is unspent rather than charged.
    const [release] = await ctx.db.select().from(schema.campaignReleases).where(eq(schema.campaignReleases.campaignId, campaign.id));
    expect(release).toMatchObject({ settled: 20_000, feeOnSettled: 2_000, feeDifference: 8_000, unusedBudget: 80_000, accruedAtClose: 0, released: 88_000, closedPath: 'ADMIN_COMPLETED' });
    const [row] = await ctx.db.select().from(schema.settlements).where(eq(schema.settlements.id, never.id));
    expect(row.status).toBe('VOID');
    expect(row.voidReason).toContain('No coverage was ever submitted');
    const audit = await auditFor('SETTLEMENT_RETURNED_NO_COVERAGE', never.id);
    expect(audit.toValue).toMatchObject({ status: 'VOID', returned: 10_000 });
    // A voided row is not payable any more, so the money cannot go out after it came back.
    const [after] = await ctx.db.select().from(schema.settlements).where(eq(schema.settlements.id, never.id));
    expect(after.status).toBe('VOID');
  });

  it('keeps the money for an agreement whose work was submitted and never judged, and names it as an exception', async () => {
    const campaign = await newCampaign(100_000);
    await approvedPayment(campaign.id, 100_000);
    const waiting = await settlement(campaign.id, 'ACCRUED', 10_000);
    await coverageFor(waiting.invitationId, 'PENDING');

    await campaigns.adminTransition(campaign.id, 'COMPLETED');

    const [release] = await ctx.db.select().from(schema.campaignReleases).where(eq(schema.campaignReleases.campaignId, campaign.id));
    expect(release).toMatchObject({ settled: 0, accruedAtClose: 10_000, unusedBudget: 90_000, released: 100_000, closedPath: 'ADMIN_COMPLETED' });
    const [row] = await ctx.db.select().from(schema.settlements).where(eq(schema.settlements.id, waiting.id));
    expect(row.status).toBe('ACCRUED');
    const audit = await auditFor('SETTLEMENT_ACCRUED_WITHOUT_APPROVAL', waiting.id);
    expect(audit.metadata).toMatchObject({ exception: 'SUBMITTED_NOT_REVIEWED', campaignId: campaign.id });
    expect(audit.toValue).toMatchObject({ status: 'ACCRUED', kept: 10_000 });
  });

  it('says a rejection that was never resubmitted is that case, not a silence', async () => {
    const campaign = await newCampaign(100_000);
    await approvedPayment(campaign.id, 100_000);
    const rejected = await settlement(campaign.id, 'ACCRUED', 10_000);
    await coverageFor(rejected.invitationId, 'REJECTED');

    await campaigns.adminTransition(campaign.id, 'COMPLETED');

    const [row] = await ctx.db.select().from(schema.settlements).where(eq(schema.settlements.id, rejected.id));
    expect(row.status).toBe('ACCRUED');
    const audit = await auditFor('SETTLEMENT_ACCRUED_WITHOUT_APPROVAL', rejected.id);
    expect(audit.metadata).toMatchObject({ exception: 'REJECTED_NOT_RESUBMITTED' });
  });

  it('returns the money once: a second close does not release or void again', async () => {
    const campaign = await newCampaign(100_000);
    await approvedPayment(campaign.id, 100_000);
    const never = await settlement(campaign.id, 'ACCRUED', 10_000);
    await campaigns.adminTransition(campaign.id, 'COMPLETED');
    const first = await ctx.db.select().from(schema.campaignReleases).where(eq(schema.campaignReleases.campaignId, campaign.id));
    expect(first).toHaveLength(1);

    // The close is the only door, and it refuses a second one; the release row itself is the guard for a
    // caller that gets as far as the arithmetic twice.
    await expect(campaigns.adminTransition(campaign.id, 'COMPLETED')).rejects.toThrow();
    const releases = await ctx.db.select().from(schema.campaignReleases).where(eq(schema.campaignReleases.campaignId, campaign.id));
    expect(releases).toHaveLength(1);
    expect(releases[0].released).toBe(110_000);
    const audits = await ctx.db.select().from(schema.auditEvents).where(and(eq(schema.auditEvents.action, 'SETTLEMENT_RETURNED_NO_COVERAGE'), eq(schema.auditEvents.subjectId, never.id)));
    expect(audits).toHaveLength(1);
  });
});
