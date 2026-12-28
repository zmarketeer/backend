import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '../src/db/db.js';
import { CampaignsService } from '../src/modules/campaigns/campaigns.service.js';
import { createTestApp, dayFrom, headers, seededContext, type TestCtx } from './helpers.js';

/**
 * What suspension does to money. Ahmed's rule: a suspended influencer does not block the campaign, owes
 * no proofs, and has no dues unless an admin reactivates the account.
 *
 * So an agreement that completes while she is suspended writes no settlement row, and the budget it
 * would have taken stays with the campaign. What was already owed when she was active is not erased: a
 * suspension stops new dues, it does not rewrite the ledger. Whether reactivating her should back-accrue
 * the suspended period is unanswered, so this file pins the behaviour that exists (nothing is
 * back-accrued) and says plainly that the question is open rather than presenting it as decided.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let campaigns: CampaignsService;
let campaignId: string;
let secondInfluencerId: string;

const rows = () => ctx.db.select().from(schema.settlements).where(eq(schema.settlements.campaignId, campaignId));

/** One invitation per campaign and influencer, so each case clears the pair it is about. */
const invitationFor = async (influencerId: string, offerNet: number | null) => {
  await ctx.db
    .delete(schema.invitations)
    .where(and(eq(schema.invitations.campaignId, campaignId), eq(schema.invitations.influencerId, influencerId)));
  const [row] = await ctx.db
    .insert(schema.invitations)
    .values({ campaignId, influencerId, status: 'PENDING', offerNet })
    .returning();
  return row;
};

/** The switch the console throws, through the route the console throws it with. */
const suspend = async (influencerId: string, isActive: boolean) => {
  const res = await request(ctx.http())
    .patch(`/v1/admin/influencers/${influencerId}`)
    .set({ Authorization: `Bearer ${seed.adminToken}` })
    .send({ isActive });
  expect(res.status).toBe(200);
};

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 6);
  campaigns = ctx.app.get(CampaignsService);
  const [campaign] = await ctx.db
    .update(schema.campaigns)
    .set({ status: 'COLLECTING_RESPONSES', budget: 1_000_000 })
    .where(eq(schema.campaigns.brandId, seed.brandId))
    .returning();
  campaignId = campaign.id;
  const others = await ctx.db
    .select({ id: schema.influencers.id })
    .from(schema.influencers)
    .where(eq(schema.influencers.approvalStatus, 'APPROVED'));
  secondInfluencerId = others.map((row) => row.id).find((id) => id !== seed.influencerProfileId) as string;
}, 180000);
afterAll(async () => {
  await ctx.close();
});

describe('accrual while suspended', () => {
  it('accrues for an active influencer, so the cases below can see money at all', async () => {
    await suspend(seed.influencerProfileId, true);
    const inv = await invitationFor(seed.influencerProfileId, 5000);
    await campaigns.acceptInvitation(inv.id);
    const row = (await rows()).find((r) => r.invitationId === inv.id);
    expect(row).toBeTruthy();
    expect(row?.amount).toBe(5000);
  });

  it('writes nothing when the agreement completes while she is suspended', async () => {
    await suspend(seed.influencerProfileId, false);
    const inv = await invitationFor(seed.influencerProfileId, 7000);
    await campaigns.acceptInvitation(inv.id);
    expect((await rows()).find((r) => r.invitationId === inv.id)).toBeUndefined();
  });

  it('leaves the campaign budget to somebody else, because the suspended agreement took none of it', async () => {
    await suspend(seed.influencerProfileId, false);
    const suspended = await invitationFor(seed.influencerProfileId, 9000);
    await campaigns.acceptInvitation(suspended.id);
    expect((await rows()).find((r) => r.invitationId === suspended.id)).toBeUndefined();

    const other = await invitationFor(secondInfluencerId, 9000);
    await campaigns.acceptInvitation(other.id);
    const row = (await rows()).find((r) => r.invitationId === other.id);
    expect(row?.amount).toBe(9000);
  });

  it('does not back-accrue when the account is reactivated, which is the open question', async () => {
    // Ahmed has not said whether reactivation should pay for the suspended period, and there is no
    // suspension history to date one from. Until he does, nothing is back-accrued.
    await suspend(seed.influencerProfileId, false);
    const suspended = await invitationFor(seed.influencerProfileId, 4000);
    await campaigns.acceptInvitation(suspended.id);
    expect((await rows()).find((r) => r.invitationId === suspended.id)).toBeUndefined();

    await suspend(seed.influencerProfileId, true);
    expect((await rows()).find((r) => r.invitationId === suspended.id)).toBeUndefined();
  });

  it('keeps a row that was already owed when the account was suspended', async () => {
    await suspend(seed.influencerProfileId, true);
    const inv = await invitationFor(seed.influencerProfileId, 6000);
    await campaigns.acceptInvitation(inv.id);
    const before = (await rows()).find((r) => r.invitationId === inv.id);
    expect(before?.status).toBe('ACCRUED');

    await suspend(seed.influencerProfileId, false);
    const after = (await rows()).find((r) => r.invitationId === inv.id);
    expect(after?.status).toBe('ACCRUED');
    expect(after?.amount).toBe(6000);
  });
});

describe('a suspended invitee does not block the campaign', () => {
  it('takes an invitation while she is suspended', async () => {
    await suspend(seed.influencerProfileId, false);
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(headers(seed.ownerToken, seed.brandId))
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'Suspended invitee campaign', startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 50000, landingUrl: 'https://example.com/landing' });
    expect(created.status).toBe(201);
    await ctx.db.update(schema.campaigns).set({ status: 'COLLECTING_RESPONSES' }).where(eq(schema.campaigns.id, created.body.id));

    const invited = await request(ctx.http())
      .post(`/v1/brand/campaigns/${created.body.id}/invitations`)
      .set(headers(seed.ownerToken, seed.brandId))
      .send({ influencerIds: [seed.influencerProfileId], branchId: seed.branchIds[0] });
    expect(invited.status).toBe(201);
    expect(invited.body.invitations).toHaveLength(1);
  });
});
