import { eq } from 'drizzle-orm';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { createSeededTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { CampaignsService } from '../src/modules/campaigns/campaigns.service.js';
import type { BrandContext } from '../src/common/auth.types.js';

let ctx: TestCtx;
let campaigns: CampaignsService;
let seeded: Awaited<ReturnType<typeof seededContext>>;

beforeAll(async () => {
  ({ ctx: ctx, seed: seeded } = await createSeededTestApp());
  campaigns = ctx.app.get(CampaignsService);
}, 240000);

afterAll(async () => {
  await ctx.close();
});

const brand = (brandId: string): BrandContext => ({ brandId, role: 'ORG_OWNER' as never, branchIds: [] });

/** Another brand entirely, for the case where the caller does not own the campaign. */
const OTHER_BRAND = '00000000-0000-4000-8000-000000000000';

/** One invitation of a seeded campaign of this brand, reset to PENDING so each case starts level. */
async function pendingInvitation(brandId: string) {
  const [campaign] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.brandId, brandId));
  if (!campaign) throw new Error('the seed left this brand without a campaign');
  const [invitation] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.campaignId, campaign.id));
  if (!invitation) throw new Error('the seeded campaign has no invitations');
  await ctx.db
    .update(schema.invitations)
    .set({ status: 'PENDING', executionStatus: 'NOT_BOOKED', visitAt: null, proposedNet: null, proposedAt: null, priceApprovedAt: null })
    .where(eq(schema.invitations.id, invitation.id));
  return { campaignId: campaign.id, invitationId: invitation.id };
}

describe('pricing an invitation', () => {
  it('records a counter-offer and the approval that completes the agreement', async () => {
    const { campaignId, invitationId } = await pendingInvitation(seeded.brandId);

    const proposed = await campaigns.proposePrice(invitationId, 12000);
    expect(proposed.status).toBe('PRICED');
    expect(proposed.proposedNet).toBe(12000);
    expect(proposed.proposedAt).toBeTruthy();
    // Nothing has been approved yet, so the stamp that completes a priced agreement is still empty.
    expect(proposed.priceApprovedAt).toBeNull();

    const approved = await campaigns.approvePrice(brand(seeded.brandId), campaignId, invitationId);
    expect(approved.status).toBe('COMPLETED');
    expect(approved.priceApprovedAt).toBeTruthy();
    // An approved price is an agreement, not a visit: the execution axis does not move.
    expect(approved.executionStatus).toBe('NOT_BOOKED');
  });

  it('refuses to approve a price nobody proposed', async () => {
    const { campaignId, invitationId } = await pendingInvitation(seeded.brandId);
    await expect(campaigns.approvePrice(brand(seeded.brandId), campaignId, invitationId)).rejects.toBeInstanceOf(ConflictException);
  });

  it('refuses a second counter-offer once the agreement is complete', async () => {
    const { campaignId, invitationId } = await pendingInvitation(seeded.brandId);
    await campaigns.proposePrice(invitationId, 9000);
    await campaigns.approvePrice(brand(seeded.brandId), campaignId, invitationId);
    await expect(campaigns.proposePrice(invitationId, 15000)).rejects.toBeInstanceOf(ConflictException);
  });

  it("will not let one brand approve another brand's invitation", async () => {
    const { campaignId, invitationId } = await pendingInvitation(seeded.brandId);
    await campaigns.proposePrice(invitationId, 11000);
    await expect(campaigns.approvePrice(brand(OTHER_BRAND), campaignId, invitationId)).rejects.toBeInstanceOf(NotFoundException);
  });
});
