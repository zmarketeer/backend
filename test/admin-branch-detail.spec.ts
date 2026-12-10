import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * A branch screen needs more than the list row.
 *
 * The admin list gives a name and a city; the row itself holds an address and coordinates, and a branch
 * keeps two schedules (opening hours and bookable visit windows) that the admin had no read of at all.
 * These are the reads that make those drawable, in the same shapes the brand-scope routes already return.
 */
let ctx: TestCtx;
let adminToken: string;
let branchId: string;

const asAdmin = () => ({ Authorization: `Bearer ${adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  const s = await seededContext(ctx);
  adminToken = s.adminToken;
  branchId = s.branchIds[0];
}, 60000);

describe('the admin branch reads', () => {
  it('returns the branch with the fields the list row does not carry', async () => {
    const res = await request(ctx.http()).get(`/v1/admin/branches/${branchId}`).set(asAdmin());
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(branchId);
    // These three exist in the table and were simply never selected for the console.
    expect(res.body).toHaveProperty('address');
    expect(res.body).toHaveProperty('latitude');
    expect(res.body).toHaveProperty('longitude');
    expect(res.body.brandName).toBeTruthy();
    expect(res.body.organizationName).toBeTruthy();
    // Timestamps keep the one shape the admin API speaks.
    expect(res.body.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('returns the branch hours, and only that branch’s', async () => {
    const res = await request(ctx.http()).get(`/v1/admin/branches/${branchId}/working-hours`).set(asAdmin());
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBeGreaterThan(0);
    for (const row of res.body) expect(row.branchId).toBe(branchId);
  });

  it('returns the branch visit windows, and only that branch’s', async () => {
    const res = await request(ctx.http()).get(`/v1/admin/branches/${branchId}/visit-windows`).set(asAdmin());
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    for (const row of res.body) expect(row.branchId).toBe(branchId);
  });

  it('answers 404 for a branch that is not there, on all three reads', async () => {
    const missing = '00000000-0000-4000-8000-000000000000';
    for (const path of ['', '/working-hours', '/visit-windows']) {
      const res = await request(ctx.http()).get(`/v1/admin/branches/${missing}${path}`).set(asAdmin());
      expect(res.status, path).toBe(404);
    }
  });

  it('answers 400 for a malformed id rather than 404', async () => {
    const res = await request(ctx.http()).get('/v1/admin/branches/not-a-uuid').set(asAdmin());
    expect(res.status).toBe(400);
  });
});
