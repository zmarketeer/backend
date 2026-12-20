import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * The clients list can be narrowed to active or suspended organizations.
 *
 * The console offers نشط/موقوف, and the select filtered nothing because the list had no filter to send. The
 * state itself was never missing - `is_active` is on every row, with suspend and restore behind it - so this is
 * the filter, additive: a request without it answers exactly what it answered before, because this endpoint is
 * live in three places and none of them should change shape.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx);
}, 240000);

afterAll(async () => {
  await ctx.close();
});

describe('the admin organizations list filtered by active state', () => {
  it('returns only the suspended clients when asked for the suspended ones', async () => {
    const all = await request(ctx.http()).get('/v1/admin/organizations?pageSize=100').set(admin());
    expect(all.status).toBe(200);
    expect(all.body.total).toBeGreaterThan(1);

    // Suspend one client the way the console does, then read the list through the filter.
    const [target] = await ctx.db.select({ id: schema.organizations.id }).from(schema.organizations).limit(1);
    await ctx.db.update(schema.organizations).set({ isActive: false }).where(eq(schema.organizations.id, target.id));

    const suspended = await request(ctx.http()).get('/v1/admin/organizations?isActive=false&pageSize=100').set(admin());
    expect(suspended.status).toBe(200);
    expect(suspended.body.items.map((row: { id: string }) => row.id)).toContain(target.id);
    expect(suspended.body.items.every((row: { isActive: boolean }) => row.isActive === false)).toBe(true);
    // The count belongs to the filtered set, not to the whole platform: the console pages on it.
    expect(suspended.body.total).toBe(suspended.body.items.length);

    const active = await request(ctx.http()).get('/v1/admin/organizations?isActive=true&pageSize=100').set(admin());
    expect(active.status).toBe(200);
    expect(active.body.items.map((row: { id: string }) => row.id)).not.toContain(target.id);
    expect(active.body.items.every((row: { isActive: boolean }) => row.isActive === true)).toBe(true);
    expect(active.body.total).toBe(active.body.items.length);

    // The two buckets are the whole list, which is what makes the two numbers on the screen add up.
    expect(active.body.total + suspended.body.total).toBe(all.body.total);
  });

  it('leaves the unfiltered list exactly as it was, suspended clients included', async () => {
    const res = await request(ctx.http()).get('/v1/admin/organizations?pageSize=100').set(admin());
    expect(res.status).toBe(200);
    // A filter that quietly hid suspended clients when it was not asked for would make a client disappear from
    // the screen without anyone choosing that.
    expect(res.body.items.some((row: { isActive: boolean }) => row.isActive === false)).toBe(true);
  });

  it('combines with the existing filters rather than replacing them', async () => {
    const res = await request(ctx.http()).get('/v1/admin/organizations?isActive=true&q=zzz-no-such-client').set(admin());
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([]);
    expect(res.body.total).toBe(0);
  });

  it('carries the filter into the CSV export so the file matches the screen', async () => {
    const csv = await request(ctx.http()).get('/v1/admin/organizations/export?isActive=false').set(admin());
    expect(csv.status).toBe(200);
    // supertest hands a text/csv response back on `.text`; `.body` is the parsed object and would read as one line.
    const lines = csv.text.trim().split('\r\n');
    // Header plus one suspended client, which is the one this spec suspended.
    expect(lines.length).toBe(2);
  });
});
