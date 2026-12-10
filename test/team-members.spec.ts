import request from 'supertest';
import { and, eq, sql } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const h = () => headers(seed.ownerToken, seed.brandId);

/** Invite someone, accept as them, and return their member row and their token. */
async function addMember(email: string, role: string, branchIds: string[] = []) {
  const invite = await request(ctx.http()).post('/v1/brand/team/invites').set(h()).send({ email, role, branchIds });
  expect(invite.status).toBe(201);
  const accepted = await request(ctx.http())
    .post(`/v1/auth/invites/${invite.body.token}/accept`)
    .send({ fullName: email.split('@')[0], password: 'password123' });
  expect(accepted.status).toBe(200);
  const members = await request(ctx.http()).get('/v1/brand/team/members').set(h());
  const row = members.body.items.find((m: any) => m.email === email);
  return { member: row, token: accepted.body.accessToken as string };
}

/**
 * A membership change is read from the audit trail, which is the one table that records it: the team
 * screen and the console read the same rows, so the change is not written into a second table beside it.
 * `subjectId` is the membership the change is about.
 */
async function eventsFor(memberId: string, action?: string) {
  return ctx.db
    .select()
    .from(schema.auditEvents)
    .where(
      and(
        eq(schema.auditEvents.subjectId, memberId),
        eq(schema.auditEvents.subjectKind, 'BRAND_MEMBER'),
        // A join and a later change are both rows about this membership; a test about one names it.
        action ? eq(schema.auditEvents.action, action) : sql`true`,
      ),
    );
}

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 8);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('team member update and removal', () => {
  it('changes a member role and branch scope, and records the change', async () => {
    const { member } = await addMember('upd.manager@example.com', 'BRAND_MANAGER');
    const res = await request(ctx.http())
      .patch(`/v1/brand/team/members/${member.memberId}`)
      .set(h())
      .send({ role: 'BRANCH_STAFF', branchIds: [seed.branchIds[0]] });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ memberId: member.memberId, role: 'BRANCH_STAFF', branchIds: [seed.branchIds[0]] });

    const roster = await request(ctx.http()).get('/v1/brand/team/members').set(h());
    const row = roster.body.items.find((m: any) => m.memberId === member.memberId);
    expect(row.role).toBe('BRANCH_STAFF');

    const events = await eventsFor(member.memberId, 'MEMBER_ROLE_CHANGED');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: 'MEMBER_ROLE_CHANGED',
      fromValue: { role: 'BRAND_MANAGER', branchIds: [] },
      toValue: { role: 'BRANCH_STAFF', branchIds: [seed.branchIds[0]] },
    });
    expect(events[0].actorUserId).toBeTruthy();
  });

  it('refuses a role outside the three a brand can grant', async () => {
    const { member } = await addMember('bad.role@example.com', 'BRAND_MANAGER');
    const res = await request(ctx.http())
      .patch(`/v1/brand/team/members/${member.memberId}`)
      .set(h())
      .send({ role: 'PLATFORM_ADMIN' });
    expect(res.status).toBe(400);
  });

  it('refuses branch staff with no branch', async () => {
    const { member } = await addMember('no.branch@example.com', 'BRAND_MANAGER');
    const res = await request(ctx.http())
      .patch(`/v1/brand/team/members/${member.memberId}`)
      .set(h())
      .send({ role: 'BRANCH_STAFF', branchIds: [] });
    expect(res.status).toBe(400);
  });

  it('does not find a member of another brand', async () => {
    // A branch of the other brand belongs to a member that is not in this brand at all.
    const other = await ctx.db
      .select()
      .from(schema.brandMembers)
      .where(eq(schema.brandMembers.brandId, seed.mixedCurrencyBrandId));
    const foreign = other.find((m) => m.role !== 'BRANCH_STAFF');
    expect(foreign).toBeTruthy();
    const patched = await request(ctx.http())
      .patch(`/v1/brand/team/members/${foreign!.id}`)
      .set(h())
      .send({ role: 'BRAND_MANAGER' });
    expect(patched.status).toBe(404);
    const removed = await request(ctx.http()).delete(`/v1/brand/team/members/${foreign!.id}`).set(h());
    expect(removed.status).toBe(404);
  });

  it('reports how many owners the brand has, not how many are on the page', async () => {
    const before = await request(ctx.http()).get('/v1/brand/team/roster?page=1&pageSize=1&status=all').set(h());
    expect(before.status).toBe(200);
    expect(before.body.items).toHaveLength(1);
    expect(before.body.ownerCount).toBe(1);
  });

  it('refuses to demote or remove the last owner', async () => {
    const owners = await ctx.db
      .select()
      .from(schema.brandMembers)
      .where(and(eq(schema.brandMembers.brandId, seed.brandId), eq(schema.brandMembers.role, 'ORG_OWNER')));
    expect(owners).toHaveLength(1);
    const lastOwner = owners[0];

    const demote = await request(ctx.http())
      .patch(`/v1/brand/team/members/${lastOwner.id}`)
      .set(h())
      .send({ role: 'BRAND_MANAGER' });
    expect(demote.status).toBe(409);

    const remove = await request(ctx.http()).delete(`/v1/brand/team/members/${lastOwner.id}`).set(h());
    expect(remove.status).toBe(409);

    const still = await ctx.db
      .select()
      .from(schema.brandMembers)
      .where(and(eq(schema.brandMembers.brandId, seed.brandId), eq(schema.brandMembers.role, 'ORG_OWNER')));
    expect(still).toHaveLength(1);
    expect(await eventsFor(lastOwner.id)).toHaveLength(0);
  });

  it('lets an owner be demoted once a second owner exists', async () => {
    const { member: second } = await addMember('second.owner@example.com', 'ORG_OWNER');
    const owners = await ctx.db
      .select()
      .from(schema.brandMembers)
      .where(and(eq(schema.brandMembers.brandId, seed.brandId), eq(schema.brandMembers.role, 'ORG_OWNER')));
    expect(owners).toHaveLength(2);

    const res = await request(ctx.http())
      .patch(`/v1/brand/team/members/${second.memberId}`)
      .set(h())
      .send({ role: 'BRAND_MANAGER' });
    expect(res.status).toBe(200);

    const after = await ctx.db
      .select()
      .from(schema.brandMembers)
      .where(and(eq(schema.brandMembers.brandId, seed.brandId), eq(schema.brandMembers.role, 'ORG_OWNER')));
    expect(after).toHaveLength(1);
  });

  it('refuses a manager who tries to change an owner', async () => {
    const { token: managerToken } = await addMember('plain.manager@example.com', 'BRAND_MANAGER');
    const owner = (
      await ctx.db
        .select()
        .from(schema.brandMembers)
        .where(and(eq(schema.brandMembers.brandId, seed.brandId), eq(schema.brandMembers.role, 'ORG_OWNER')))
    )[0];
    expect(owner).toBeTruthy();

    const patched = await request(ctx.http())
      .patch(`/v1/brand/team/members/${owner.id}`)
      .set(headers(managerToken, seed.brandId))
      .send({ role: 'BRAND_MANAGER' });
    expect(patched.status).toBe(403);

    const removed = await request(ctx.http())
      .delete(`/v1/brand/team/members/${owner.id}`)
      .set(headers(managerToken, seed.brandId));
    expect(removed.status).toBe(403);

    // A manager may still manage a non-owner, which is the half the permissions matrix grants.
    const { member: staffish } = await addMember('manageable@example.com', 'BRAND_MANAGER');
    const ok = await request(ctx.http())
      .patch(`/v1/brand/team/members/${staffish.memberId}`)
      .set(headers(managerToken, seed.brandId))
      .send({ role: 'BRANCH_STAFF', branchIds: [seed.branchIds[0]] });
    expect(ok.status).toBe(200);
  });

  it('removes a member and records who did it', async () => {
    const { member } = await addMember('leaver@example.com', 'BRANCH_STAFF', [seed.branchIds[0]]);
    const res = await request(ctx.http()).delete(`/v1/brand/team/members/${member.memberId}`).set(h());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ memberId: member.memberId, removed: true });

    const gone = await ctx.db.select().from(schema.brandMembers).where(eq(schema.brandMembers.id, member.memberId));
    expect(gone).toHaveLength(0);

    const events = await eventsFor(member.memberId, 'MEMBER_REMOVED');
    expect(events).toHaveLength(1);
    // A removal has no state after it: `to` is null and that is the meaning, not a missing value.
    expect(events[0]).toMatchObject({ action: 'MEMBER_REMOVED', toValue: null });
    expect(events[0].fromValue).toEqual({ role: 'BRANCH_STAFF', branchIds: [seed.branchIds[0]] });
    expect(events[0].actorUserId).toBeTruthy();

    const again = await request(ctx.http()).delete(`/v1/brand/team/members/${member.memberId}`).set(h());
    expect(again.status).toBe(404);
  });
});
