import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { and, eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createSeededTestApp, headers, seededContext, type TestCtx, dayFrom } from './helpers.js';

/**
 * The audit trail answers "who changed this, when, and from what to what" for the three classes of
 * change that matter: money, membership and campaign state, plus the console's own decisions about a
 * person. Before this, only a campaign review and a verification decision wrote a row, so the console's
 * audit screen had almost nothing to open on.
 *
 * Every row goes through `recordAudit`, and these assertions are about the shape it guarantees: a stable
 * action code, a subject a detail screen can query by, and a from/to pair that is the same shape whichever
 * writer produced it.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ({ ctx: ctx, seed: seed } = await createSeededTestApp());
}, 120000);

afterAll(async () => {
  await ctx.close();
});

describe('the trail records what changed', () => {
  it('writes an influencer approval with the state it moved from and to', async () => {
    const approved = await request(ctx.http()).post(`/v1/admin/influencers/${seed.influencerProfileId}/approve`).set(admin());
    expect(approved.status).toBe(201);

    const [row] = await ctx.db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.subjectId, seed.influencerProfileId), eq(schema.auditEvents.action, 'INFLUENCER_APPROVED')));
    expect(row, 'an approval left no row in the trail').toBeTruthy();
    expect(row.actorKind).toBe('USER');
    expect(row.actorUserId).toBeTruthy();
    expect(row.fromValue).toBeTruthy();
    expect(row.toValue).toMatchObject({ approvalStatus: 'APPROVED' });
  });

  it('writes a visibility change as its own action, because that is what the console did', async () => {
    const hidden = await request(ctx.http()).patch(`/v1/admin/influencers/${seed.influencerProfileId}`).set(admin()).send({ isVisible: false });
    expect(hidden.status).toBe(200);

    const [row] = await ctx.db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.subjectId, seed.influencerProfileId), eq(schema.auditEvents.action, 'INFLUENCER_HIDDEN')));
    expect(row, 'hiding a person from discovery left no row').toBeTruthy();
    expect(row.toValue).toMatchObject({ isVisible: false });
  });

  it('writes a campaign create and delete, and the delete carries what was deleted', async () => {
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(brand())
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'حملة للأرشيف', startsOn: dayFrom(1), endsOn: dayFrom(21), budget: 50000, branchIds: [seed.branchIds[0]] } as never);
    expect(created.status).toBe(201);

    const [made] = await ctx.db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.subjectId, created.body.id), eq(schema.auditEvents.action, 'CAMPAIGN_CREATED')));
    expect(made?.toValue).toMatchObject({ status: 'DRAFT' });

    const removed = await request(ctx.http()).delete(`/v1/brand/campaigns/${created.body.id}`).set(brand());
    expect(removed.status).toBe(200);

    const [gone] = await ctx.db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.subjectId, created.body.id), eq(schema.auditEvents.action, 'CAMPAIGN_DELETED')));
    expect(gone, 'deleting a campaign left no row').toBeTruthy();
    expect(gone.toValue).toBeNull();
    expect(gone.fromValue).toMatchObject({ name: 'حملة للأرشيف' });
  });

  it('writes group creation and deletion, so a deleted list is not a silence', async () => {
    // A group takes people a brand may invite, and the profile above was hidden earlier in this file.
    const [available] = await ctx.db
      .select({ id: schema.influencers.id })
      .from(schema.influencers)
      .where(and(eq(schema.influencers.approvalStatus, 'APPROVED'), eq(schema.influencers.isVisible, true)));
    const group = await request(ctx.http())
      .post('/v1/brand/influencer-groups')
      .set(brand())
      .send({ name: 'قائمة للأرشيف', influencerIds: [available.id] } as never);
    expect(group.status).toBe(201);

    const [made] = await ctx.db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.subjectId, group.body.id), eq(schema.auditEvents.action, 'GROUP_CREATED')));
    expect(made?.toValue).toMatchObject({ name: 'قائمة للأرشيف' });

    const deleted = await request(ctx.http()).delete(`/v1/brand/influencer-groups/${group.body.id}`).set(brand());
    expect(deleted.status).toBe(200);
    const [gone] = await ctx.db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.subjectId, group.body.id), eq(schema.auditEvents.action, 'GROUP_DELETED')));
    expect(gone?.fromValue).toMatchObject({ name: 'قائمة للأرشيف', memberCount: 1 });
  });

  it('writes a membership change where the team screen will read it', async () => {
    const invited = await request(ctx.http())
      .post('/v1/brand/team/invites')
      .set(brand())
      .send({ email: 'audit.member@example.com', role: 'BRAND_MANAGER', branchIds: [] } as never);
    expect(invited.status).toBe(201);

    const [row] = await ctx.db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.subjectId, invited.body.id), eq(schema.auditEvents.action, 'MEMBER_INVITED')));
    expect(row, 'an invite left no row in the trail').toBeTruthy();
    expect(row.scope).toBe('BRAND');
    expect(row.organizationId).toBeTruthy();
    expect(row.toValue).toMatchObject({ role: 'BRAND_MANAGER' });
  });

  it('serves those rows back to the brand through the route the team screen will use', async () => {
    const page = await request(ctx.http()).get('/v1/brand/audit-events?pageSize=100').set(brand());
    expect(page.status).toBe(200);
    const actions = page.body.items.map((item: { action: string }) => item.action);
    expect(actions).toContain('CAMPAIGN_CREATED');
    expect(actions).toContain('GROUP_CREATED');
    expect(actions).toContain('MEMBER_INVITED');
    // The before-and-after pair reaches the wire: the screen renders these two fields directly, so a
    // schema that documents them while the service sends them, or the reverse, is how a column ends up
    // empty on exactly the rows that should show a change.
    const created = page.body.items.find((item: { action: string }) => item.action === 'CAMPAIGN_CREATED');
    expect(created).toHaveProperty('from');
    expect(created.from).toBeNull();
    expect(created.to).toMatchObject({ status: 'DRAFT' });
    const deleted = page.body.items.find((item: { action: string }) => item.action === 'CAMPAIGN_DELETED');
    expect(deleted).toHaveProperty('to');
    expect(deleted.to).toBeNull();
    // The platform's own decisions are not a brand's to read.
    expect(actions).not.toContain('INFLUENCER_APPROVED');
    const withState = page.body.items.find((item: { action: string }) => item.action === 'GROUP_CREATED');
    expect(withState.to).toBeTruthy();
  });
});
