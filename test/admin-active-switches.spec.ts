import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { AdminService } from '../src/modules/platform/admin.service.js';

/**
 * The two suspend switches the console draws: an organization's, which decides whether its people can
 * sign in, and a platform admin's, which refuses to lock the console out of itself.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let orgId: string;
let ownerUserId: string;
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 3);
  const [owner] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'owner1@zmarketeer.com'));
  ownerUserId = owner.id;
  const [org] = await ctx.db.select().from(schema.organizations).where(eq(schema.organizations.ownerUserId, owner.id));
  orgId = org.id;
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('the organization sign-in switch', () => {
  it('reports the flag on the list and on the single read', async () => {
    const list = await request(ctx.http()).get('/v1/admin/organizations').set(admin());
    expect(list.status).toBe(200);
    const row = list.body.items.find((item: { id: string }) => item.id === orgId);
    expect(row.isActive).toBe(true);

    const one = await request(ctx.http()).get(`/v1/admin/organizations/${orgId}`).set(admin());
    expect(one.status).toBe(200);
    expect(one.body.isActive).toBe(true);
  });

  it('suspends sign-in for its people, and only that', async () => {
    const off = await request(ctx.http()).patch(`/v1/admin/organizations/${orgId}`).set(admin()).send({ isActive: false });
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({ id: orgId, isActive: false });

    // The token the owner already holds stops opening anything: the guard reads the same row.
    const refused = await request(ctx.http()).get('/v1/admin/staff').set({ Authorization: `Bearer ${seed.ownerToken}` });
    expect(refused.status).toBe(401);

    // Signing in again is refused as a suspension, not as a bad password.
    const login = await request(ctx.http()).post('/v1/auth/login').send({ email: 'owner1@zmarketeer.com', password: process.env.SEED_DEMO_PASSWORD });
    expect(login.status).toBe(401);
    expect(String(login.body.message)).toContain('suspended');

    // Nothing else moved: her brands and campaigns are where they were.
    const [brand] = await ctx.db.select().from(schema.brands).where(eq(schema.brands.id, seed.brandId));
    expect(brand.organizationId).toBe(orgId);

    const on = await request(ctx.http()).patch(`/v1/admin/organizations/${orgId}`).set(admin()).send({ isActive: true });
    expect(on.status).toBe(200);
    // The same token works again: what was refused was the switch, not the session.
    const allowed = await request(ctx.http()).get('/v1/admin/staff').set({ Authorization: `Bearer ${seed.ownerToken}` });
    expect(allowed.status).toBe(403);
  });
});

describe('the staff account switch', () => {
  it('refuses to let an admin suspend their own account', async () => {
    const me = await request(ctx.http()).get('/v1/admin/staff').set(admin());
    const mine = me.body.items.find((item: { email: string }) => item.email === 'admin@zmarketeer.com');
    const res = await request(ctx.http()).patch(`/v1/admin/staff/${mine.id}`).set(admin()).send({ isActive: false });
    expect(res.status).toBe(400);
    expect(String(res.body.message)).toContain('حسابك');
  });

  it('refuses to suspend the last active admin', async () => {
    // The route cannot reach this case with an admin as the actor: the self rule fires first, because an
    // actor who is an admin is by definition one active admin besides the target. It is a guard against
    // the other order of events (two admins suspending each other at once), so it is proved on the
    // service, with an actor that is not the target.
    await ctx.db
      .insert(schema.users)
      .values({ email: 'second-admin@zmarketeer.com', passwordHash: 'unused', fullName: 'مدير ثانٍ', role: 'PLATFORM_ADMIN', isActive: false });
    const [me] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'admin@zmarketeer.com'));
    const service = ctx.app.get(AdminService);
    await expect(service.updateStaffActive(me.id, false, '00000000-0000-4000-8000-000000000001')).rejects.toThrow('آخر حساب إدارة');
    const [after] = await ctx.db.select().from(schema.users).where(eq(schema.users.id, me.id));
    expect(after.isActive).toBe(true);
  });

  it('suspends another admin, and the suspension takes effect at once', async () => {
    const [other] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, 'second-admin@zmarketeer.com'));
    const res = await request(ctx.http()).patch(`/v1/admin/staff/${other.id}`).set(admin()).send({ isActive: true });
    expect(res.status).toBe(200);
    const [after] = await ctx.db.select().from(schema.users).where(eq(schema.users.id, other.id));
    expect(after.isActive).toBe(true);

    const off = await request(ctx.http()).patch(`/v1/admin/staff/${other.id}`).set(admin()).send({ isActive: false });
    expect(off.status).toBe(200);
    const [back] = await ctx.db.select().from(schema.users).where(eq(schema.users.id, other.id));
    expect(back.isActive).toBe(false);
  });
});
