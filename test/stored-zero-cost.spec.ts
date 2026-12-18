import { eq } from 'drizzle-orm';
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
  it('records what the close does today: it accepts 0/0/0 as a genuine split', async () => {
    // 110,000 paid in, the row says nothing was spent on influencer cost and no fee was charged on it, and one
    // agreement has already been settled at 20,000.
    const { campaign, payment } = await paidCampaign(110_000, { budget: 100_000, influencerCost: 0, serviceFee: 0, vatAmount: 0, feeRateBp: 1000 });
    await settled(campaign.id, 20_000);

    await campaigns.adminTransition(campaign.id, 'COMPLETED');

    const [release] = await ctx.db.select().from(schema.campaignReleases).where(eq(schema.campaignReleases.campaignId, campaign.id));
    const audit = await ctx.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.subjectId, campaign.id));
    // The defect in one line: the release hands back 88,000 while its own breakdown says nothing was spent on
    // influencer cost, no fee difference is owed and no VAT comes back. The total is right and the components
    // are a lie, because `figuresAreReproducible` reads 0/0/0 as a genuine split.
    console.log('release at close:', JSON.stringify({ paymentId: payment.id, released: release?.released, unusedBudget: release?.unusedBudget, feeDifference: release?.feeDifference, vatDifference: release?.vatDifference, settled: release?.settled, feeOnSettled: release?.feeOnSettled }));
    expect(release?.unusedBudget).toBe(0);
    expect(release?.feeDifference).toBe(0);
    expect(release?.vatDifference).toBe(0);
    expect(release?.released).toBe(88_000);
    // And nothing in the record says the stored figures were ever questioned.
    expect(audit.map((row) => row.action)).not.toContain('PAYMENT_FIGURES_UNREPRODUCIBLE');
  });
});
