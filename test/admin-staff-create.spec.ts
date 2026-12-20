import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createSeededTestApp, type TestCtx } from './helpers.js';

/**
 * Adding a staff account from the console.
 *
 * The staff table could suspend and restore and had no way to add anyone, so a new hire meant a person with
 * database access. This is the row the list serves, written: who they are, what they may do, and whether they
 * are active.
 *
 * No invite is sent. The console offered a choice between inviting and setting a password, and this platform has
 * no approved outbound email path - so the choice is not in the contract, and the account is created with a
 * password nobody holds and reaches its owner through the reset flow. A control that claims to have invited
 * someone it never contacted is worse than no control.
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

const create = (body: Record<string, unknown>) => request(ctx.http()).post('/v1/admin/staff').set(admin()).send(body);

describe('adding a staff account', () => {
  it('creates the account, answers the list row shape, and the list carries it', async () => {
    const email = `rt-staff-${uniq()}@oktomart.com`;
    const res = await create({ fullName: 'موظف جديد', email, role: 'PLATFORM_ADMIN', isActive: true });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ fullName: 'موظف جديد', email, role: 'PLATFORM_ADMIN', isActive: true });
    // The id is what the row's audit trail hangs from, and a person who has never signed in has no session
    // rather than a missing column.
    expect(res.body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.body.lastSessionAt).toBeNull();
    expect(typeof res.body.createdAt).toBe('string');

    const list = await request(ctx.http()).get('/v1/admin/staff?page=1&pageSize=100').set(admin());
    expect(list.status).toBe(200);
    const row = (list.body.items as { email: string }[]).find((item) => item.email === email);
    expect(row).toBeDefined();
  });

  it('stores بانتظار التفعيل as an inactive account rather than a separate state', async () => {
    const email = `rt-staff-${uniq()}@oktomart.com`;
    const res = await create({ fullName: 'موظف بانتظار', email, role: 'BRANCH_STAFF', isActive: false });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.isActive).toBe(false);
    const [row] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, email));
    expect(row.isActive).toBe(false);
  });

  it('creates an account nobody can sign into until its owner resets the password', async () => {
    const email = `rt-staff-${uniq()}@oktomart.com`;
    const res = await create({ fullName: 'موظف', email, role: 'PLATFORM_ADMIN', isActive: true });
    expect(res.status).toBe(201);
    const [row] = await ctx.db.select().from(schema.users).where(eq(schema.users.email, email));
    // A hash exists and is not a known password: the row satisfies the column without inventing a credential
    // that somebody could be told out of band.
    expect(row.passwordHash.length).toBeGreaterThan(20);
    const login = await request(ctx.http()).post('/v1/auth/login').send({ email, password: 'rt-staff-password' });
    expect(login.status).not.toBe(200);
  });

  it('refuses a second account for the same address', async () => {
    const email = `rt-staff-${uniq()}@oktomart.com`;
    const first = await create({ fullName: 'الأول', email, role: 'PLATFORM_ADMIN', isActive: true });
    expect(first.status).toBe(201);
    const second = await create({ fullName: 'التاني', email: email.toUpperCase(), role: 'PLATFORM_ADMIN', isActive: true });
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('STAFF_EMAIL_TAKEN');
  });

  it('refuses a role the column does not take', async () => {
    const res = await create({ fullName: 'موظف', email: `rt-staff-${uniq()}@oktomart.com`, role: 'SUPERUSER', isActive: true });
    expect(res.status).toBe(400);
  });
});
