import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * An admin detail route asked for a row that does not exist answers "not found", not a server error.
 *
 * A 5xx where the answer is "no such row" reads as an outage to whoever hits it, and the console can only draw
 * its not-found page for a 400 or a 404 - anything else is a gateway error page in the address bar. This walks
 * every admin detail route with an id that is a valid uuid and belongs to nothing, and holds the answer to 404
 * (or 400 where the route validates something else first). A 500 fails the case and names the route.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });
const MISSING = '00000000-0000-4000-8000-000000000000';

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx);
}, 240000);

afterAll(async () => {
  await ctx.close();
});

/** Every admin detail route that takes an id in its path. */
const ROUTES = [
  '/v1/admin/organizations/:id',
  '/v1/admin/brands/:id',
  '/v1/admin/branches/:id',
  '/v1/admin/branches/:id/working-hours',
  '/v1/admin/branches/:id/visit-windows',
  '/v1/admin/campaigns/:id',
  '/v1/admin/campaigns/:id/settlements',
  '/v1/admin/campaigns/:id/invitations',
  '/v1/admin/influencers/:id',
  '/v1/admin/influencers/:id/detail',
  '/v1/admin/users/:id/devices',
];

describe('an admin detail route asked for a row that does not exist', () => {
  it('answers 404 rather than a server error, on every route that takes an id', async () => {
    const wrong: string[] = [];
    for (const route of ROUTES) {
      const res = await request(ctx.http()).get(route.replace(':id', MISSING)).set(admin());
      if (res.status !== 404) wrong.push(`${route} -> ${res.status}`);
    }
    expect(wrong).toEqual([]);
  });
});
