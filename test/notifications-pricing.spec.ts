import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq, isNotNull } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { CampaignsService } from '../src/modules/campaigns/campaigns.service.js';
import { createSeededTestApp, seededContext, type TestCtx } from './helpers.js';
import type { BrandContext } from '../src/common/auth.types.js';

let ctx: TestCtx;
let campaigns: CampaignsService;
let seed: Awaited<ReturnType<typeof seededContext>>;
let brandUserIds: string[];

const brand = (brandId: string): BrandContext => ({ brandId, role: 'ORG_OWNER' as never, branchIds: [] });

/**
 * One invitation of this brand's campaign, reset to PENDING so each case starts level.
 *
 * The row has to belong to an influencer who has a login: only the seed's first eight do, and the rest are
 * profiles without an account. A notification to an influencer with no user has nowhere to go, so the
 * emitter writes nothing - correctly - and a case that grabbed one of those rows would be measuring the
 * seed's ordering rather than the emitter. Ordered by id for the same reason: the read must be the same
 * row on every run.
 */
async function pendingInvitation(brandId: string) {
  const [campaign] = await ctx.db
    .select()
    .from(schema.campaigns)
    .where(eq(schema.campaigns.brandId, brandId))
    .orderBy(schema.campaigns.id)
    .limit(1);
  if (!campaign) throw new Error('the seed left this brand without a campaign');
  const [invitation] = await ctx.db
    .select({ invitation: schema.invitations })
    .from(schema.invitations)
    .innerJoin(schema.influencers, eq(schema.influencers.id, schema.invitations.influencerId))
    .where(and(eq(schema.invitations.campaignId, campaign.id), isNotNull(schema.influencers.userId)))
    .orderBy(schema.invitations.id)
    .limit(1)
    .then((rows) => rows.map((r) => r.invitation));
  if (!invitation) throw new Error('the seeded campaign has no invitation to an influencer with a login');
  await ctx.db
    .update(schema.invitations)
    .set({ status: 'PENDING', executionStatus: 'NOT_BOOKED', visitAt: null, proposedNet: null, proposedAt: null, priceApprovedAt: null })
    .where(eq(schema.invitations.id, invitation.id));
  return { campaignId: campaign.id, currency: campaign.currency, invitation };
}

const rowsFor = async (userId: string) =>
  (await ctx.db.select().from(schema.notifications).where(eq(schema.notifications.userId, userId))).filter(
    (r) => r.category === 'invitations',
  );

const influencerUserOf = async (influencerId: string) =>
  (await ctx.db.select({ userId: schema.influencers.userId }).from(schema.influencers).where(eq(schema.influencers.id, influencerId)))[0]
    .userId!;

beforeAll(async () => {
  ({ ctx: ctx, seed: seed } = await createSeededTestApp());
  campaigns = ctx.app.get(CampaignsService);
  brandUserIds = (
    await ctx.db.select({ userId: schema.brandMembers.userId }).from(schema.brandMembers).where(eq(schema.brandMembers.brandId, seed.brandId))
  ).map((r) => r.userId);
}, 240000);

afterAll(async () => {
  await ctx.close();
});

describe('the pricing and answer emitters', () => {
  it('tells the brand a price was proposed, with the number and its own currency, and not the influencer', async () => {
    const { invitation, currency } = await pendingInvitation(seed.brandId);
    await campaigns.proposePrice(invitation.id, 12_000);

    for (const userId of brandUserIds) {
      const rows = await rowsFor(userId);
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe('amount');
      expect(rows[0].amount).toBe(12_000);
      // The campaign's currency, never a default and never a sum across campaigns.
      expect(rows[0].currency).toBe(currency);
    }
    expect(await rowsFor(await influencerUserOf(invitation.influencerId))).toHaveLength(0);
  });

  it('tells the influencer the number was approved, and not the brand that approved it', async () => {
    const { campaignId, invitation } = await pendingInvitation(seed.brandId);
    await campaigns.proposePrice(invitation.id, 9_500);
    const before = (await rowsFor(brandUserIds[0])).length;

    await campaigns.approvePrice(brand(seed.brandId), campaignId, invitation.id);

    const mine = await rowsFor(await influencerUserOf(invitation.influencerId));
    expect(mine).toHaveLength(1);
    expect(mine[0].statusLabel).toBe('تم التسعير');
    expect(mine[0].amount).toBe(9_500);
    expect((await rowsFor(brandUserIds[0])).length).toBe(before);
  });

  it('tells the brand the influencer declined, and nothing goes back to the influencer', async () => {
    const { invitation } = await pendingInvitation(seed.brandId);
    const before = (await rowsFor(brandUserIds[0])).length;
    // The influencer's own count is read as a delta: an earlier case in this file already gave her
    // an approval row, and a negative assertion on a total would be measuring that instead.
    const influencerId = await influencerUserOf(invitation.influencerId);
    const influencerBefore = (await rowsFor(influencerId)).length;
    await campaigns.setInvitationStatus(invitation.id, 'DECLINED');

    const rows = await rowsFor(brandUserIds[0]);
    expect(rows.length).toBe(before + 1);
    expect(rows.some((r) => r.statusLabel === 'معتذرة')).toBe(true);
    expect((await rowsFor(influencerId)).length).toBe(influencerBefore);
  });
});
