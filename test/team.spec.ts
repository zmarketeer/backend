import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createSeededTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const h = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ({ ctx: ctx, seed: seed } = await createSeededTestApp());
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('team and permissions', () => {
  it('requires a branch for branch staff', async () => {
    const res = await request(ctx.http()).post('/v1/brand/team/invites').set(h()).send({ email: 'staff2@example.com', role: 'BRANCH_STAFF' });
    expect(res.status).toBe(400);
  });

  it('refuses branches that belong to another brand', async () => {
    const res = await request(ctx.http())
      .post('/v1/brand/team/invites')
      .set(h())
      .send({ email: 'staff3@example.com', role: 'BRANCH_STAFF', branchIds: seed.mixedCurrencyBranchIds });
    expect(res.status).toBe(400);
  });

  it('refuses inviting someone already on the team', async () => {
    const res = await request(ctx.http()).post('/v1/brand/team/invites').set(h()).send({ email: 'owner1@zmarketeer.com', role: 'BRAND_MANAGER' });
    expect(res.status).toBe(409);
  });

  it('invites a manager, accepts the invite, and lists the new member', async () => {
    const invite = await request(ctx.http())
      .post('/v1/brand/team/invites')
      .set(h())
      .send({ email: 'manager@example.com', role: 'BRAND_MANAGER', branchIds: [seed.branchIds[0]] });
    expect(invite.status).toBe(201);
    expect(invite.body.token).toHaveLength(64);

    const listed = await request(ctx.http()).get('/v1/brand/team/invites').set(h());
    expect(listed.body.items.some((i: any) => i.email === 'manager@example.com')).toBe(true);

    const accepted = await request(ctx.http())
      .post(`/v1/auth/invites/${invite.body.token}/accept`)
      .send({ fullName: 'New Manager', password: 'password123' });
    expect(accepted.status).toBe(200);
    expect(accepted.body.brandId).toBe(seed.brandId);
    expect(accepted.body.accessToken).toBeTruthy();

    const members = await request(ctx.http()).get('/v1/brand/team/members').set(h());
    expect(members.body.items.some((m: any) => m.email === 'manager@example.com' && m.role === 'BRAND_MANAGER')).toBe(true);

    // The accepted member can use the brand workspace.
    const asMember = await request(ctx.http())
      .get('/v1/brand/branches')
      .set(headers(accepted.body.accessToken, seed.brandId));
    expect(asMember.status).toBe(200);

    const reused = await request(ctx.http())
      .post(`/v1/auth/invites/${invite.body.token}/accept`)
      .send({ fullName: 'New Manager', password: 'password123' });
    expect(reused.status).toBe(404);
  });

  it('refuses an expired invite', async () => {
    const invite = await request(ctx.http())
      .post('/v1/brand/team/invites')
      .set(h())
      .send({ email: 'late@example.com', role: 'BRAND_MANAGER' });
    await ctx.db
      .update(schema.teamInvites)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.teamInvites.id, invite.body.id));
    const res = await request(ctx.http())
      .post(`/v1/auth/invites/${invite.body.token}/accept`)
      .send({ fullName: 'Late', password: 'password123' });
    expect(res.status).toBe(403);
  });

  it('requires a password when the invited person has no account', async () => {
    const invite = await request(ctx.http())
      .post('/v1/brand/team/invites')
      .set(h())
      .send({ email: 'nopass@example.com', role: 'BRAND_MANAGER' });
    const res = await request(ctx.http()).post(`/v1/auth/invites/${invite.body.token}/accept`).send({ fullName: 'No Pass' });
    expect(res.status).toBe(400);
  });

  it('gives branch staff the branch-scoped screens and refuses her everything else', async () => {
    // She holds the four BRANCH-scoped codes, so the reads those codes name answer her - scoped to her own branch,
    // which the campaign list and the branch read already enforce. What she must not reach is the brand's team, its
    // money, its profile, or creating a campaign: those codes are BRAND-scoped and no grant gives them to her.
    const staffHeaders = headers(seed.staffToken, seed.brandId);
    expect((await request(ctx.http()).get('/v1/brand/campaigns').set(staffHeaders)).status).toBe(200);
    const branches = await request(ctx.http()).get('/v1/brand/branches').set(staffHeaders);
    expect(branches.status).toBe(200);
    // Scoped, not the whole brand: her grant reads one branch, and the list is where that has to be true.
    expect((branches.body as { id: string }[]).map((row) => row.id)).toEqual([seed.branchIds[0]]);
    expect((await request(ctx.http()).get('/v1/brand/team/members').set(staffHeaders)).status).toBe(403);
    expect((await request(ctx.http()).get('/v1/brand/wallet').set(staffHeaders)).status).toBe(403);
    const create = await request(ctx.http()).post('/v1/brand/campaigns').set(staffHeaders).send({});
    expect(create.status).toBe(403);
    const checkin = await request(ctx.http()).post('/v1/brand/checkin').set(staffHeaders).send({ token: 'not-a-real-token' });
    expect(checkin.status).toBe(404);
  });

  it('counts and pages only the invites the screen asked for', async () => {
    // manager@example.com was accepted earlier in this file. A pending list that still counts it
    // tells the screen there is one more invitation to chase than there is.
    const pending = await request(ctx.http()).get('/v1/brand/team/invites?status=pending&pageSize=50').set(h());
    expect(pending.status).toBe(200);
    expect(pending.body.items.every((i: any) => i.acceptedAt === null)).toBe(true);
    expect(pending.body.items.some((i: any) => i.email === 'manager@example.com')).toBe(false);
    expect(pending.body.total).toBe(pending.body.items.length);

    const accepted = await request(ctx.http()).get('/v1/brand/team/invites?status=accepted&pageSize=50').set(h());
    expect(accepted.body.items.map((i: any) => i.email)).toContain('manager@example.com');

    const all = await request(ctx.http()).get('/v1/brand/team/invites?pageSize=50').set(h());
    expect(all.body.total).toBe(pending.body.total + accepted.body.total);

    // A page is a page: the second one is a different row, and the total describes the whole list.
    const first = await request(ctx.http()).get('/v1/brand/team/invites?status=all&pageSize=1&page=1').set(h());
    const second = await request(ctx.http()).get('/v1/brand/team/invites?status=all&pageSize=1&page=2').set(h());
    expect(first.body.total).toBe(all.body.total);
    expect(first.body.items).toHaveLength(1);
    expect(second.body.items[0].id).not.toBe(first.body.items[0].id);
  });
});

describe('workspace switcher', () => {
  it('lists the brands a member can open', async () => {
    const res = await request(ctx.http()).get('/v1/me/brands').set({ Authorization: `Bearer ${seed.ownerToken}` });
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0]).toMatchObject({ name: 'Nile Home', role: 'ORG_OWNER', branchCount: 2 });
    expect(res.body[0].currencies).toEqual(['EGP']);
    expect(res.body[0].defaultBranchId).toBeTruthy();
  });

  it('is empty for someone with no brand', async () => {
    const res = await request(ctx.http()).get('/v1/me/brands').set({ Authorization: `Bearer ${seed.influencerToken}` });
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  it('requires authentication', async () => {
    expect((await request(ctx.http()).get('/v1/me/brands')).status).toBe(401);
  });
});
