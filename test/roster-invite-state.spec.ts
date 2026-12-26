import request from 'supertest';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * Whether a team row is a person on the team or an invitation that ran out.
 *
 * The roster used to answer only `kind`: MEMBER or INVITE. An invite past its expiry date is still an
 * INVITE, so it drew as somebody waiting to join, and a brand read a team that was larger than it is
 * and never sent the invitation again. The state is the missing fact, and these cases pin it.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const h = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

describe('the state of a team row', () => {
  it('reads a fresh invite as PENDING and an invite past its date as EXPIRED', async () => {
    const created = await request(ctx.http())
      .post('/v1/brand/team/invites')
      .set(h())
      .send({ email: 'fresh@example.com', role: 'BRANCH_STAFF', branchIds: [seed.branchIds[0]] });
    expect(created.status).toBe(201);

    // An invite that ran out is written straight to the table: the API refuses to mint one in the past,
    // which is the right rule for a real invitation and the wrong tool for testing the read.
    const [stale] = await ctx.db
      .insert(schema.teamInvites)
      .values({
        brandId: seed.brandId,
        email: 'stale@example.com',
        role: 'BRAND_MANAGER',
        branchIds: [],
        tokenHash: 'stale-token-hash-for-the-roster-test',
        expiresAt: new Date(Date.now() - 86_400_000),
      })
      .returning();

    const roster = await request(ctx.http()).get('/v1/brand/team/roster?pageSize=50').set(h());
    expect(roster.status).toBe(200);
    const fresh = roster.body.items.find((row: any) => row.email === 'fresh@example.com');
    const old = roster.body.items.find((row: any) => row.email === 'stale@example.com');
    expect(fresh).toMatchObject({ kind: 'INVITE', state: 'PENDING' });
    expect(old).toMatchObject({ kind: 'INVITE', state: 'EXPIRED', inviteId: stale.id });
    // Still listed, because the brand has to be able to see it and invite again: hiding it would make the
    // expired row invisible rather than expired.
    expect(old.role).toBe('BRAND_MANAGER');
  });

  it('reads a member as ACTIVE, and a deactivated one as SUSPENDED rather than gone', async () => {
    const roster = await request(ctx.http()).get('/v1/brand/team/roster?pageSize=50').set(h());
    const staff = roster.body.items.find((row: any) => row.kind === 'MEMBER' && row.role === 'BRANCH_STAFF');
    expect(staff.state).toBe('ACTIVE');

    // A member other than the caller: deactivating the owner would end the session making the call, and
    // the point here is what the roster says about somebody else's row.
    await ctx.db.update(schema.users).set({ isActive: false }).where(eq(schema.users.id, staff.userId));
    const after = await request(ctx.http()).get('/v1/brand/team/roster?pageSize=50').set(h());
    const suspended = after.body.items.find((row: any) => row.userId === staff.userId);
    // The row survives with its state, so the screen can say why the person is not working rather than
    // dropping somebody from the team list without a word.
    expect(suspended).toMatchObject({ kind: 'MEMBER', state: 'SUSPENDED', isActive: false });
  });
});
