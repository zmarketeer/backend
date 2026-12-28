import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { desc, eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { PASSWORD, createSeededTestApp, type TestCtx } from './helpers.js';

/**
 * Setting a staff member's password from the console.
 *
 * A staff account is created with a password nobody holds, and the reset flow was the only way to give its owner
 * one - but that flow sends an email, and this platform has no approved outbound email path. So a new hire could
 * be created and could not sign in. The console's card for this (staff and password) asks for the write.
 *
 * The route is narrow on purpose: only a platform admin account can be its target, because a route that sets any
 * account's password is a way into every account on the platform rather than a staff screen.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof createSeededTestApp>>['seed'];
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });
const uniq = () => Math.random().toString(36).slice(2, 8);

beforeAll(async () => {
  ({ ctx, seed } = await createSeededTestApp());
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

async function newStaff(role = 'PLATFORM_ADMIN') {
  const email = `pw-staff-${uniq()}@oktomart.com`;
  const res = await request(ctx.http())
    .post('/v1/admin/staff')
    .set(admin())
    .send({ fullName: 'موظف', email, role, isActive: true });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { id: res.body.id as string, email };
}

const setPassword = (id: string, body: Record<string, unknown>) =>
  request(ctx.http()).patch(`/v1/admin/staff/${id}/password`).set(admin()).send(body);

const signIn = (email: string, password: string) =>
  request(ctx.http()).post('/v1/auth/login').send({ email, password });

describe("setting a staff member's password", () => {
  it('writes a password that signs in, and answers the server clock the write happened on', async () => {
    const staff = await newStaff();
    const before = Date.now();
    const res = await setPassword(staff.id, { password: 'a-real-password-1' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.id).toBe(staff.id);

    // The receipt is the server's time, not the caller's: a console on a wrong clock must not be able to say a
    // password was set at a moment it was not.
    const setAt = Date.parse(res.body.passwordSetAt);
    expect(Number.isNaN(setAt)).toBe(false);
    expect(setAt).toBeGreaterThanOrEqual(before - 1_000);
    expect(setAt).toBeLessThanOrEqual(Date.now() + 1_000);

    const login = await signIn(staff.email, 'a-real-password-1');
    expect(login.status, JSON.stringify(login.body)).toBe(200);

    // The random password the account was created with is gone, so the only way in is the one that was set.
    const previous = await signIn(staff.email, 'rt-staff-password');
    expect(previous.status).not.toBe(200);
  });

  it('refuses a password under the floor signup and the reset link use, and writes nothing', async () => {
    const staff = await newStaff();
    const res = await setPassword(staff.id, { password: 'short7!' });
    expect(res.status).toBe(400);
    expect(res.body.issues.map((issue: { path: string[] }) => issue.path.join('.'))).toContain('password');

    // Refused before the row was touched: the value that was refused cannot sign in either.
    const login = await signIn(staff.email, 'short7!');
    expect(login.status).not.toBe(200);
  });

  it('refuses an id that is not a staff account, so it is not a way into every account', async () => {
    const [influencer] = await ctx.db.select().from(schema.users).where(eq(schema.users.role, 'INFLUENCER')).limit(1);
    expect(influencer).toBeDefined();

    const res = await setPassword(influencer.id, { password: 'a-real-password-1' });
    expect(res.status).toBe(404);

    // Her own password still works, which is how this proves nothing was written to her row.
    const login = await signIn(influencer.email, PASSWORD);
    expect(login.status, JSON.stringify(login.body)).toBe(200);
  });

  it('refuses an id that does not exist, rather than answering as if it had set one', async () => {
    const res = await setPassword('00000000-0000-4000-8000-000000000000', { password: 'a-real-password-1' });
    expect(res.status).toBe(404);
  });

  it('ends the sessions the account already had, instead of leaving one running under the old credential', async () => {
    const staff = await newStaff();
    await setPassword(staff.id, { password: 'first-password-1' });
    const session = await signIn(staff.email, 'first-password-1');
    expect(session.status, JSON.stringify(session.body)).toBe(200);

    const before = await request(ctx.http())
      .get('/v1/admin/staff?page=1&pageSize=1')
      .set({ Authorization: `Bearer ${session.body.accessToken}` });
    expect(before.status).toBe(200);

    await setPassword(staff.id, { password: 'second-password-2' });

    const after = await request(ctx.http())
      .get('/v1/admin/staff?page=1&pageSize=1')
      .set({ Authorization: `Bearer ${session.body.accessToken}` });
    expect(after.status).toBe(401);
  });

  it('records who set whose password, and nothing about the password itself', async () => {
    const staff = await newStaff();
    await setPassword(staff.id, { password: 'a-real-password-1' });

    const [row] = await ctx.db
      .select()
      .from(schema.auditEvents)
      .where(eq(schema.auditEvents.subjectId, staff.id))
      .orderBy(desc(schema.auditEvents.createdAt))
      .limit(1);

    expect(row.action).toBe('STAFF_PASSWORD_SET');
    // The actor is the account whose token made the call, not the target and not nobody.
    const [actor] = await ctx.db.select().from(schema.users).where(eq(schema.users.id, row.actorUserId as string));
    expect(actor.role).toBe('PLATFORM_ADMIN');
    expect(actor.email).not.toBe(staff.email);

    // A trail that describes a credential is a trail that leaks one: no plaintext, no hash, no prefix.
    const recorded = JSON.stringify(row);
    expect(recorded).not.toContain('a-real-password-1');
    expect(recorded.toLowerCase()).not.toContain('scrypt');
  });
});
