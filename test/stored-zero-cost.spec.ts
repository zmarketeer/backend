import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { CampaignsService } from '../src/modules/campaigns/campaigns.service.js';

/**
 * The stored zero on a payment row, and what the close does with it.
 *
 * A receipt written before its invitation completed stored `campaign_payments.influencer_cost` as 0. #369
 * stopped the payment summary reading that zero, but the release at close reads the column directly, and it
 * reads it through `figuresAreReproducible` - which computes fee = 0 x rate and VAT = 0 x (0 + 0), finds both
 * equal to what the row stored, and calls the zero a genuine stored split.
 *
 * These tests are the record of that, in two steps: the first pins what the close does today, the second pins
 * what it must do instead. The guard's job is to make "nothing was spent" and "nobody wrote the figure" two
 * different answers.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let campaigns: CampaignsService;
let influencerIds: string[];
let adminUserId: string;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 8);
  campaigns = ctx.app.get(CampaignsService);
  influencerIds = (await ctx.db.select({ id: schema.influencers.id }).from(schema.influencers).limit(8)).map((row) => row.id);
  // A payment row names who filed it, so the fixture names the platform admin the seed created.
  const [admin] = await ctx.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.role, 'PLATFORM_ADMIN')).limit(1);
  adminUserId = admin.id;
}, 120000);
afterAll(async () => {
  await ctx.close();
});

let next = 0;

/** A campaign with one payment, written with the split the caller names. */
async function paidCampaign(amount: number, figures: { budget: number; influencerCost: number; serviceFee: number; vatAmount: number; feeRateBp: number }) {
  const [campaign] = await ctx.db
    .insert(schema.campaigns)
    .values({ brandId: seed.brandId, name: `zero ${Math.random()}`, status: 'ACTIVE', currency: 'EGP', budget: figures.budget })
    .returning();
  const [payment] = await ctx.db
    .insert(schema.campaignPayments)
    .values({
      campaignId: campaign.id,
      amount,
      budget: figures.budget,
      currency: 'EGP',
      feeRateBp: figures.feeRateBp,
      vatRateBp: 0,
      influencerCost: figures.influencerCost,
      serviceFee: figures.serviceFee,
      vatAmount: figures.vatAmount,
      receiptKey: 'k',
      submittedByUserId: adminUserId,
      status: 'APPROVED',
    } as never)
    .returning();
  return { campaign, payment };
}

/** One settled agreement on the campaign, with the approved coverage that makes it payable. */
async function settled(campaignId: string, amount: number) {
  const influencerId = influencerIds[next++ % influencerIds.length];
  const [invitation] = await ctx.db
    .insert(schema.invitations)
    .values({ campaignId, influencerId, status: 'COMPLETED', offerNet: amount, executionStatus: 'CONTENT_APPROVED' })
    .returning();
  await ctx.db
    .insert(schema.coverages)
    .values({ invitationId: invitation.id, platform: 'INSTAGRAM', format: 'POST', deliverableKey: 'INSTAGRAM:POST', status: 'APPROVED', url: 'https://example.com/p', reviewedAt: new Date() });
  const [row] = await ctx.db
    .insert(schema.settlements)
    .values({ campaignId, invitationId: invitation.id, influencerId, brandId: seed.brandId, currency: 'EGP', amount, basis: 'OFFER_ACCEPTED', status: 'PAYABLE', payableAt: new Date() })
    .returning();
  return row;
}

describe('a payment row whose stored influencer cost is zero', () => {
  it('refuses the release, writes the reason, and still lets the campaign close', async () => {
    // 110,000 paid in, the row says nothing was spent on influencer cost and no fee was charged on it, and one
    // agreement has already been settled at 20,000. Before the guard, the close handed back 88,000 while its own
    // breakdown reported 0 unused, 0 fee difference and 0 VAT difference - a right total with a lying breakdown.
    const { campaign, payment } = await paidCampaign(110_000, { budget: 100_000, influencerCost: 0, serviceFee: 0, vatAmount: 0, feeRateBp: 1000 });
    await settled(campaign.id, 20_000);

    await campaigns.adminTransition(campaign.id, 'COMPLETED');

    // No release row, so no money moved and nothing was credited on a figure nobody can trust.
    expect(await ctx.db.select().from(schema.campaignReleases).where(eq(schema.campaignReleases.campaignId, campaign.id))).toHaveLength(0);
    const [skipped] = await ctx.db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.action, 'CAMPAIGN_RELEASE_SKIPPED'), eq(schema.auditEvents.subjectId, campaign.id)));
    expect((skipped.toValue as { code: string }).code).toBe('PAYMENT_STORED_COST_IS_ZERO');
    expect((skipped.toValue as { paymentId: string }).paymentId).toBe(payment.id);
    expect((skipped.toValue as { message: string }).message).toContain('a person has to correct the payment');

    // Refusing does not strand the campaign: it closes, and the money it could not return stays visible as a
    // skipped release rather than as a payment nobody can close.
    const [closed] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, campaign.id));
    expect(closed.status).toBe('COMPLETED');
  });

  it('still releases a payment whose stored cost is real, so the guard is about the zero and nothing else', async () => {
    const { campaign } = await paidCampaign(110_000, { budget: 100_000, influencerCost: 100_000, serviceFee: 10_000, vatAmount: 0, feeRateBp: 1000 });
    await settled(campaign.id, 20_000);

    await campaigns.adminTransition(campaign.id, 'COMPLETED');

    const [release] = await ctx.db.select().from(schema.campaignReleases).where(eq(schema.campaignReleases.campaignId, campaign.id));
    // 20,000 settled plus the 2,000 fee on it; 80,000 unused and 8,000 of fee difference come back with it.
    expect(release).toMatchObject({ settled: 20_000, feeOnSettled: 2_000, unusedBudget: 80_000, feeDifference: 8_000, released: 88_000 });
  });

  it('keeps the gift path working: a gift campaign is priced by the country fee and carries no stored cost to distrust', async () => {
    // A gift payment carries no fee rate at all, which is the answer the release already gives before it looks at
    // any cost: there is no budget-and-fee split to make, so the zero is not a missing figure there, it is the rule.
    const { campaign } = await paidCampaign(5_000, { budget: 0, influencerCost: 0, serviceFee: 0, vatAmount: 0, feeRateBp: null as never });
    await ctx.db.update(schema.campaigns).set({ compensation: 'GIFT' }).where(eq(schema.campaigns.id, campaign.id));

    await campaigns.adminTransition(campaign.id, 'COMPLETED');

    const [skipped] = await ctx.db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.action, 'CAMPAIGN_RELEASE_SKIPPED'), eq(schema.auditEvents.subjectId, campaign.id)));
    expect((skipped.toValue as { code: string }).code).toBe('PAYMENT_IS_A_GIFT');
  });
});
