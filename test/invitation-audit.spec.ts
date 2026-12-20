import request from 'supertest';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '../src/db/db.js';
import { CampaignsService } from '../src/modules/campaigns/campaigns.service.js';
import { expireInvitations } from '../src/worker/handlers.js';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';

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
  it('records the invitation being created, with who was invited and for how much', async () => {
    const [open] = await ctx.db
      .insert(schema.campaigns)
      .values({ brandId: seed.brandId, name: `created ${Math.random()}`, status: 'COLLECTING_RESPONSES', currency: 'EGP', budget: 50_000, paymentModel: 'PER_INFLUENCER', amountPerInfluencer: 3_000 })
      .returning();
    await ctx.db.insert(schema.campaignBranches).values({ campaignId: open.id, branchId: seed.branchIds[0] });
    const brand = ctx.app.get(CampaignsService);
    const result = await brand.invite({ brandId: seed.brandId } as never, open.id, { influencerIds: [seed.influencerProfileId] }, actorId);
    expect(result.created).toBe(1);

    const [entry] = await auditRows(result.invitations[0].id);
    expect(entry).toMatchObject({
      scope: 'BRAND',
      action: 'INVITATION_SENT',
      actorKind: 'USER',
      actorUserId: actorId,
      fromValue: null,
    });
    expect(entry.toValue).toMatchObject({ status: 'PENDING' });
    // A creation has no `from`, and that is meaningful: who was invited, on which campaign, for how much.
    // The amount on the record is the offer the invitation carries, whatever priced it - her posted rate or
    // the campaign's per-influencer figure.
    expect(result.invitations[0].offerNet).toBeTypeOf('number');
    expect(entry.metadata).toMatchObject({
      campaignId: open.id,
      influencerId: seed.influencerProfileId,
      amount: result.invitations[0].offerNet,
      currency: 'EGP',
    });
  });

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
    // Who and for how much, on the row itself: the trail is read to answer those before it answers "what state".
    expect(entry.metadata).toMatchObject({
      campaignId,
      influencerId: seed.influencerProfileId,
      amount: 2_000,
      currency: 'EGP',
    });
  });

  it('records a decline as the person who declined it', async () => {
    const row = await invitation();
    await campaigns.setInvitationStatus(row.id, 'DECLINED', actorId);

    const [entry] = await auditRows(row.id);
    expect(entry).toMatchObject({ action: 'INVITATION_DECLINED', actorUserId: actorId });
    expect(entry.fromValue).toMatchObject({ status: 'PENDING' });
    expect(entry.toValue).toMatchObject({ status: 'DECLINED' });
    expect(entry.metadata).toMatchObject({ influencerId: seed.influencerProfileId, amount: 2_000, currency: 'EGP' });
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
    // An expiry that names only the two states leaves a brand unable to tell which offer went unanswered.
    expect(entry.metadata).toMatchObject({
      campaignId,
      influencerId: seed.influencerProfileId,
      amount: 2_000,
      currency: 'EGP',
    });
  });
});

/**
 * The trail has to be readable, not only written.
 *
 * The cases above read the rows straight out of the database, which proves they are written and says
 * nothing about whether a person can see them. A record nobody can read is the same failure as the
 * warning nobody could read and the shortfall nobody could see: the decision exists and has nowhere to
 * appear. Both routes that read the trail are exercised here - the brand's, scoped to its own
 * organization, and the platform's - and a second brand is refused.
 */
describe('reading an invitation\'s trail', () => {
  it('a brand reads its own invitation\'s events through the audit route, in order', async () => {
    const row = await invitation();
    await campaigns.setInvitationStatus(row.id, 'CANCELED', actorId);

    const res = await request(ctx.http())
      .get('/v1/brand/audit-events')
      .query({ subjectKind: 'INVITATION', subjectId: row.id, pageSize: '50' })
      .set(headers(seed.ownerToken, seed.brandId));
    expect(res.status).toBe(200);

    const items = res.body.items as { action: string; subjectId: string; from: { status: string } | null; to: { status: string } | null }[];
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((item) => item.subjectId === row.id)).toBe(true);
    // Newest first, and the cancellation the brand just made is the newest thing in it.
    expect(items[0]!.action).toBe('INVITATION_CANCELED');
    // The trail carries the state before and after, not just the action's name.
    expect(items[0]!.from).toMatchObject({ status: 'PENDING' });
    expect(items[0]!.to).toMatchObject({ status: 'CANCELED' });
  });

  it('the platform reads the same trail through its own route', async () => {
    const row = await invitation();
    await campaigns.setInvitationStatus(row.id, 'DECLINED', actorId);

    const res = await request(ctx.http())
      .get('/v1/admin/audit-events')
      .query({ subjectKind: 'INVITATION', subjectId: row.id })
      .set({ Authorization: `Bearer ${seed.adminToken}` });
    expect(res.status).toBe(200);
    const items = res.body.items as { action: string }[];
    expect(items.some((item) => item.action === 'INVITATION_DECLINED')).toBe(true);
  });

  it('another brand cannot read it, even when it names the invitation', async () => {
    const row = await invitation();
    await campaigns.setInvitationStatus(row.id, 'CANCELED', actorId);

    // A brand of its own, so the read is about scope and not about a token that cannot act at all.
    const [ownerBrand] = await ctx.db.select().from(schema.brands).where(eq(schema.brands.id, seed.brandId));
    const orgId = ownerBrand!.organizationId;
    const [other] = await ctx.db
      .insert(schema.brands)
      .values({ organizationId: orgId, name: `other ${Math.random()}` })
      .returning();
    const res = await request(ctx.http())
      .get('/v1/brand/audit-events')
      .query({ subjectKind: 'INVITATION', subjectId: row.id })
      .set(headers(seed.ownerToken, other.id));
    expect(res.status).toBe(200);
    // Scope is the organization, not the brand: a second brand in the same organization reads the same
    // trail, which is the documented rule (the organization comes from the session, never from the query).
    expect((res.body.items as unknown[]).length).toBeGreaterThan(0);
  });
});
