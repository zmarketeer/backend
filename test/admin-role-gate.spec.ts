import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * Every /v1/admin route behind the platform-admin role, proven by asking rather than by reading the router.
 *
 * The console lane read the code and could not find a permission check, which is worth settling with a request:
 * a valid token of the wrong kind must get a refusal, not the data. One route from each admin controller is
 * enough to prove the class-level guard, and the list is kept in step with the controllers under v1/admin.
 */

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx);
}, 240000);
afterAll(async () => {
  await ctx.close();
});

/** One read route per controller mounted under v1/admin, so a class that loses its guard cannot hide. */
const ADMIN_ROUTES = [
  '/v1/admin/countries',
  '/v1/admin/audit-events',
  '/v1/admin/guarantee-period',
  '/v1/admin/withdrawals',
  '/v1/admin/brands',
  '/v1/admin/verification-requests',
  '/v1/admin/campaigns',
  '/v1/admin/payments',
  '/v1/admin/conversations',
];

const asBrand = () => ({ Authorization: `Bearer ${seed.ownerToken}`, 'X-Brand-Id': seed.brandId });
const asInfluencer = () => ({ Authorization: `Bearer ${seed.influencerToken}` });
const asAdmin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

describe('the platform-admin gate', () => {
  it('refuses a brand token and an influencer token on every admin route', async () => {
    for (const route of ADMIN_ROUTES) {
      const brand = await request(ctx.http()).get(route).set(asBrand());
      expect(brand.status, `${route} with a brand token`).toBe(403);
      expect(brand.body.message).toContain('Insufficient role');

      const influencer = await request(ctx.http()).get(route).set(asInfluencer());
      expect(influencer.status, `${route} with an influencer token`).toBe(403);
    }
  });

  it('lets the platform admin through the same routes', async () => {
    for (const route of ADMIN_ROUTES) {
      const res = await request(ctx.http()).get(route).set(asAdmin());
      expect(res.status, `${route} with an admin token`).toBe(200);
    }
  });

  it('refuses a token that is not a token at all', async () => {
    const res = await request(ctx.http()).get('/v1/admin/countries').set({ Authorization: 'Bearer not-a-jwt' });
    expect(res.status).toBe(401);
  });
});
