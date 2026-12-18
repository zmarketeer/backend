import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '../src/db/db.js';
import { CampaignsService } from '../src/modules/campaigns/campaigns.service.js';
import { createTestApp, dayFrom, seededContext, type TestCtx } from './helpers.js';

/**
 * A campaign closes itself when its end date passes.
 *
 * Nothing that returns a brand's money should depend on somebody remembering, so the scheduler takes the
 * same path a person's close takes. These cases hold the three things that make that safe: a due campaign
 * closes and releases, a second run releases nothing again, and a campaign whose end date passed before the
 * job first ran is picked up rather than skipped.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let campaigns: CampaignsService;
let adminUserId: string;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
  campaigns = ctx.app.get(CampaignsService);
  const [admin] = await ctx.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, 'admin@zmarketeer.com'));
  adminUserId = admin.id;
}, 180000);
afterAll(async () => {
  await ctx.close();
});

/** A live campaign of this brand, ending on the given day, with an approved payment when asked for. */
async function liveCampaign(opts: { endsOn: string; paid?: { cost: number; fee: number } }) {
  const [campaign] = await ctx.db
    .insert(schema.campaigns)
    .values({
      brandId: seed.brandId,
      name: `auto-close-${Math.random().toString(36).slice(2, 8)}`,
      currency: 'EGP',
      budget: 100_000,
      status: 'ACTIVE',
      startsOn: dayFrom(-30),
      endsOn: opts.endsOn,
    })
    .returning();
  let paymentId: string | null = null;
  if (opts.paid) {
    const [payment] = await ctx.db
      .insert(schema.campaignPayments)
      .values({
        campaignId: campaign.id,
        amount: opts.paid.cost + opts.paid.fee,
        budget: 100_000,
        currency: 'EGP',
        feeRateBp: 1000,
        influencerCost: opts.paid.cost,
        serviceFee: opts.paid.fee,
        vatAmount: 0,
        vatRateBp: 0,
        status: 'APPROVED',
        kind: 'CAMPAIGN',
        // The row records who filed the receipt and who approved it: both are part of the payment's history,
        // and neither has a default because a payment nobody submitted is not a payment.
        submittedByUserId: adminUserId,
        submittedAt: new Date(),
        reviewedByUserId: adminUserId,
        reviewedAt: new Date(),
      })
      .returning();
    paymentId = payment.id;
  }
  return { campaign, paymentId };
}

const releases = (campaignId: string) =>
  ctx.db.select().from(schema.campaignReleases).where(eq(schema.campaignReleases.campaignId, campaignId));

describe('a campaign that reaches its end date', () => {
  it('closes itself, and a campaign whose end date passed long ago is picked up too', async () => {
    const old = await liveCampaign({ endsOn: dayFrom(-9) });
    const result = await campaigns.closeDueCampaigns();
    expect(result.failed).toEqual([]);
    expect(result.closed).toContain(old.campaign.id);

    const [after] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, old.campaign.id));
    expect(after.status).toBe('COMPLETED');
  });

  it('releases the money the campaign never spent, including an agreement nobody submitted work for, through the same path a person close takes', async () => {
    const paid = await liveCampaign({ endsOn: dayFrom(-3), paid: { cost: 10_000, fee: 1_000 } });
    // One agreement nobody ever submitted work for. Its money is unspent, so the close returns it to the brand
    // instead of keeping it: the row goes back out of the charge and is voided, which is the rule the release
    // path now applies to every accrued row with no coverage behind it.
    const [invitation] = await ctx.db
      .insert(schema.invitations)
      .values({ campaignId: paid.campaign.id, influencerId: seed.influencerProfileId, status: 'COMPLETED', offerNet: 10_000, executionStatus: 'NOT_BOOKED' })
      .returning();
    await ctx.db.insert(schema.settlements).values({
      campaignId: paid.campaign.id,
      invitationId: invitation.id,
      influencerId: seed.influencerProfileId,
      brandId: seed.brandId,
      currency: 'EGP',
      amount: 10_000,
      basis: 'OFFER_ACCEPTED',
      status: 'ACCRUED',
    });

    const result = await campaigns.closeDueCampaigns();
    expect(result.closed).toContain(paid.campaign.id);
    const rows = await releases(paid.campaign.id);
    expect(rows).toHaveLength(1);
    // Nothing was delivered and nothing was submitted, so nothing is charged: the whole 11,000 the brand paid
    // comes back, and the row cannot be paid afterwards because it is void. A row that does have a coverage
    // behind it is kept instead, and settlement-release.spec.ts holds that side.
    expect(rows[0].settled).toBe(0);
    expect(rows[0].accruedAtClose).toBe(0);
    expect(rows[0].released).toBe(11_000);
    const [settlement] = await ctx.db.select().from(schema.settlements).where(eq(schema.settlements.campaignId, paid.campaign.id));
    expect(settlement.status).toBe('VOID');
  });

  it('does not close or release twice when it runs again', async () => {
    const paid = await liveCampaign({ endsOn: dayFrom(-2), paid: { cost: 5_000, fee: 500 } });
    const first = await campaigns.closeDueCampaigns();
    expect(first.closed).toContain(paid.campaign.id);
    const before = await releases(paid.campaign.id);

    const second = await campaigns.closeDueCampaigns();
    expect(second.closed).not.toContain(paid.campaign.id);
    const after = await releases(paid.campaign.id);
    expect(after).toHaveLength(before.length);
    expect(after).toHaveLength(1);
  });

  it('leaves a campaign that has not reached its end date alone', async () => {
    const running = await liveCampaign({ endsOn: dayFrom(5) });
    await campaigns.closeDueCampaigns();
    const [after] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, running.campaign.id));
    expect(after.status).toBe('ACTIVE');
    expect(await releases(running.campaign.id)).toEqual([]);
  });
});
