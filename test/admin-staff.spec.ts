import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * The staff list the console parses. It accepts this envelope or shows a failed-read card, so the
 * wrapper keys and the field names are the contract, not a preference.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('the platform staff list', () => {
  it('answers the envelope the console parses, with the admin it seeded', async () => {
    const res = await request(ctx.http()).get('/v1/admin/staff').set(admin());
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['items', 'page', 'pageSize', 'total']);
    expect(res.body.total).toBeGreaterThanOrEqual(1);

    const row = res.body.items.find((item: { email: string }) => item.email === 'admin@zmarketeer.com');
    expect(row).toMatchObject({ role: 'PLATFORM_ADMIN', isActive: true });
    expect(typeof row.fullName).toBe('string');
    // Derived from the newest refresh token: the seeded admin signed in to get this very token, so the
    // field carries a date. Null means "never signed in", never "unknown".
    expect(row.lastSessionAt).not.toBeNull();
  });

  it('counts the staff, not the page', async () => {
    await ctx.db.insert(schema.users).values({
      email: 'second-admin@zmarketeer.com',
      passwordHash: 'not-used-by-this-case',
      fullName: 'مدير ثانٍ',
      role: 'PLATFORM_ADMIN',
    });

    const res = await request(ctx.http()).get('/v1/admin/staff').query({ pageSize: 1 }).set(admin());
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.total).toBe(2);
    expect(res.body.pageSize).toBe(1);

    // A person who has never signed in has no session date, and the row says so instead of guessing.
    const second = await request(ctx.http()).get('/v1/admin/staff').query({ pageSize: 100 }).set(admin());
    const row = second.body.items.find((item: { email: string }) => item.email === 'second-admin@zmarketeer.com');
    expect(row.lastSessionAt).toBeNull();
  });

  it('is a platform read: a brand owner is refused', async () => {
    const refused = await request(ctx.http())
      .get('/v1/admin/staff')
      .set({ Authorization: `Bearer ${seed.ownerToken}` });
    expect(refused.status).toBe(403);
  });
});
