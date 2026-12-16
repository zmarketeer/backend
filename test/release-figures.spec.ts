import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '../src/db/db.js';
import { figuresAreReproducible } from '../src/modules/campaigns/rates.js';
import { CampaignsService } from '../src/modules/campaigns/campaigns.service.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * A payment row whose split the pricing path could not have produced.
 *
 * `submit()` writes the cost, the fee and the VAT from one `priceCampaign` call, so a real row always
 * satisfies fee = rate x cost and VAT = rate x (cost + fee). Production carries one that satisfies
 * neither - 2,850 cost with a 250 fee and 35 VAT - and the release used to net a refund against it,
 * telling a brand it had 350 of budget unused on a campaign that consumed every pound it paid while the
 * VAT that was never collected stayed invisible.
 *
 * The two cases below are the same campaign total: 3,135 either way, because the split was wrong rather
 * than the total. One row is reproducible and must behave exactly as before; the other is not and must be
 * named as an incident, with the release built from the agreements and the rate in force.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let campaigns: CampaignsService;
let adminUserId: string;
let influencerIds: string[];

const newCampaign = async (budget: number) => {
  const [campaign] = await ctx.db
    .insert(schema.campaigns)
    .values({ brandId: seed.brandId, name: `figures ${Math.random()}`, status: 'ACTIVE', currency: 'EGP', budget })
    .returning();
  return campaign;
};

let next = 0;
const settledInvitation = async (campaignId: string, status: 'PAYABLE' | 'PAID', amount: number) => {
  const influencerId = influencerIds[next++ % influencerIds.length];
  const [invitation] = await ctx.db
    .insert(schema.invitations)
    .values({ campaignId, influencerId, status: 'COMPLETED', offerNet: amount })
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
      payableAt: new Date(),
      ...(status === 'PAID' ? { paidAt: new Date(), paidByUserId: adminUserId, paymentReference: 'R-1', paidAmount: amount } : {}),
    })
    .returning();
  return row;
};

/** An approved receipt with the exact split given, so a test can write a row no rule reproduces. */
const approvedPayment = async (
  campaignId: string,
  figures: { influencerCost: number; serviceFee: number; vatAmount: number; amount: number; budget: number },
) => {
  const [payment] = await ctx.db
    .insert(schema.campaignPayments)
    .values({
      campaignId,
      amount: figures.amount,
      budget: figures.budget,
      currency: 'EGP',
      feeRateBp: 1000,
      vatRateBp: 1400,
      influencerCost: figures.influencerCost,
      serviceFee: figures.serviceFee,
      vatAmount: figures.vatAmount,
      receiptKey: 'k',
      submittedByUserId: adminUserId,
      status: 'APPROVED',
    })
    .returning();
  return payment;
};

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

describe('whether a stored split could have come out of the pricing path', () => {
  it('accepts a row the rule reproduces and a row that never carried the split', () => {
    expect(figuresAreReproducible({ influencerCost: 2_500, serviceFee: 250, vatAmount: 385, feeRateBp: 1000, vatRateBp: 1400 })).toMatchObject({ ok: true, fields: [] });
    // A gift payment is priced by the country's fixed fee, so it has no rate to reproduce.
    expect(figuresAreReproducible({ influencerCost: 0, serviceFee: 500, vatAmount: 70, feeRateBp: null, vatRateBp: 1400 }).ok).toBe(true);
    // A row from before these columns existed carries nothing to contradict.
    expect(figuresAreReproducible({ influencerCost: null, serviceFee: null, vatAmount: null, feeRateBp: 1000, vatRateBp: 1400 }).ok).toBe(true);
  });

  it('rejects the production shape and states each gap', () => {
    const check = figuresAreReproducible({ influencerCost: 2_850, serviceFee: 250, vatAmount: 35, feeRateBp: 1000, vatRateBp: 1400 });
    expect(check.ok).toBe(false);
    // The fee the rule gives on 2,850 is 285, not 250; the VAT is 14% of (2,850 + 285) = 439, not 35.
    expect(check.fields).toEqual(['serviceFee', 'vatAmount']);
    expect(check.feeShortfall).toBe(35);
    expect(check.vatShortfall).toBe(404);
  });
});

describe('the release when the stored split is not reproducible', () => {
  it('does not net the refund against the stored cost, and records the shortfall', async () => {
    const campaign = await newCampaign(2_850);
    const payment = await approvedPayment(campaign.id, { influencerCost: 2_850, serviceFee: 250, vatAmount: 35, amount: 3_135, budget: 2_850 });
    await settledInvitation(campaign.id, 'PAID', 2_500);

    await campaigns.adminTransition(campaign.id, 'COMPLETED');

    const [release] = await ctx.db.select().from(schema.campaignReleases).where(eq(schema.campaignReleases.campaignId, campaign.id));
    // The brand paid 3,135 and consumed 3,135, so nothing comes back and nothing reads as unused.
    expect(release).toMatchObject({ settled: 2_500, released: 0, unusedBudget: 0, feePaid: 250, vatPaid: 385, feeDifference: 0, vatDifference: 0 });

    const [incident] = await ctx.db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.action, 'PAYMENT_FIGURES_UNREPRODUCIBLE'), eq(schema.auditEvents.subjectId, payment.id)));
    expect(incident).toBeTruthy();
    expect(incident.fromValue).toMatchObject({ influencerCost: 2_850, serviceFee: 250, vatAmount: 35 });
    expect(incident.toValue).toMatchObject({ influencerCost: 2_500, serviceFee: 250, vatAmount: 385 });
    expect(incident.metadata).toMatchObject({ campaignId: campaign.id, fields: ['serviceFee', 'vatAmount'], vatShortfall: 404, amount: 3_135 });
  }, 60000);

  it('behaves exactly as before on a row the rule reproduces, and records no incident', async () => {
    const campaign = await newCampaign(2_500);
    const payment = await approvedPayment(campaign.id, { influencerCost: 2_500, serviceFee: 250, vatAmount: 385, amount: 3_135, budget: 2_500 });
    await settledInvitation(campaign.id, 'PAID', 2_500);

    await campaigns.adminTransition(campaign.id, 'COMPLETED');

    const [release] = await ctx.db.select().from(schema.campaignReleases).where(eq(schema.campaignReleases.campaignId, campaign.id));
    expect(release).toMatchObject({ settled: 2_500, released: 0, unusedBudget: 0, feePaid: 250, vatPaid: 385, feeDifference: 0, vatDifference: 0 });

    const incidents = await ctx.db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.action, 'PAYMENT_FIGURES_UNREPRODUCIBLE'), eq(schema.auditEvents.subjectId, payment.id)));
    expect(incidents).toHaveLength(0);
  }, 60000);
});
