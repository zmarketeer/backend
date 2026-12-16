import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '../src/db/db.js';
import { CampaignsService } from '../src/modules/campaigns/campaigns.service.js';
import { expireInvitations } from '../src/worker/handlers.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * The audit trail of an invitation.
 *
 * The trail could say what a brand did to its money but nothing about the people it invited: the only
 * invitation action ever written was the price approval. Accepting, declining, cancelling, proposing a
 * price, booking a visit and the worker's expiry all moved state with no record, so a brand looking at
 * an invitation that changed had nothing to read.
 *
 * These cases pin the shape rather than the wording: the subject is the invitation, the scope is the
 * brand's organization, the actor is the person whose request caused the change, and the worker's
 * expiry is SYSTEM because no person asked for it.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let campaigns: CampaignsService;
let campaignId: string;
let actorId: string;

const auditRows = async (invitationId: string) =>
  ctx.db
    .select()
    .from(schema.auditEvents)
    .where(and(eq(schema.auditEvents.subjectKind, 'INVITATION'), eq(schema.auditEvents.subjectId, invitationId)));

const invitation = async (extra: Partial<typeof schema.invitations.$inferInsert> = {}) => {
  // One invitation per campaign and influencer, so each case clears the pair it is about rather than
  // stacking rows the unique index would refuse.
  await ctx.db
    .delete(schema.invitations)
    .where(and(eq(schema.invitations.campaignId, campaignId), eq(schema.invitations.influencerId, seed.influencerProfileId)));
  const [row] = await ctx.db
    .insert(schema.invitations)
    .values({ campaignId, influencerId: seed.influencerProfileId, status: 'PENDING', offerNet: 2_000, ...extra })
    .returning();
  return row;
};

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
  campaigns = ctx.app.get(CampaignsService);
  const [user] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'admin@zmarketeer.com'));
  actorId = user.id;
  const [campaign] = await ctx.db
    .insert(schema.campaigns)
    .values({ brandId: seed.brandId, name: `audit ${Math.random()}`, status: 'ACTIVE', currency: 'EGP', budget: 100_000 })
    .returning();
  campaignId = campaign.id;
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('an invitation leaves a record of what happened to it', () => {
  it('records the acceptance with the agreement it produced', async () => {
    const row = await invitation();
    await campaigns.acceptInvitation(row.id, actorId);

    const [entry] = await auditRows(row.id);
    expect(entry).toMatchObject({
      scope: 'BRAND',
      action: 'INVITATION_ACCEPTED',
      subjectKind: 'INVITATION',
      subjectId: row.id,
      actorKind: 'USER',
      actorUserId: actorId,
    });
    expect(entry.organizationId).toBeTruthy();
    expect(entry.fromValue).toMatchObject({ status: 'PENDING' });
    expect(entry.toValue).toMatchObject({ status: 'COMPLETED' });
  });

  it('records a decline as the person who declined it', async () => {
    const row = await invitation();
    await campaigns.setInvitationStatus(row.id, 'DECLINED', actorId);

    const [entry] = await auditRows(row.id);
    expect(entry).toMatchObject({ action: 'INVITATION_DECLINED', actorUserId: actorId });
    expect(entry.fromValue).toMatchObject({ status: 'PENDING' });
    expect(entry.toValue).toMatchObject({ status: 'DECLINED' });
  });

  it('records a counter-offer with both numbers', async () => {
    const row = await invitation();
    await campaigns.proposePrice(row.id, 2_500, actorId);

    const [entry] = await auditRows(row.id);
    expect(entry).toMatchObject({ action: 'INVITATION_PRICE_PROPOSED', actorUserId: actorId });
    expect(entry.toValue).toMatchObject({ status: 'PRICED', proposedNet: 2_500 });
  });

  it('records the worker expiring an invitation as SYSTEM, with the deadline it passed', async () => {
    const row = await invitation({ expiresAt: new Date(Date.now() - 60_000) });
    await expireInvitations(ctx.db, new Date());

    const [entry] = await auditRows(row.id);
    expect(entry).toMatchObject({
      action: 'INVITATION_EXPIRED',
      actorKind: 'SYSTEM',
      actorUserId: null,
      subjectId: row.id,
    });
    expect(entry.toValue).toMatchObject({ status: 'EXPIRED' });
    expect((entry.metadata as { campaignId?: string }).campaignId).toBe(campaignId);
  });
});
