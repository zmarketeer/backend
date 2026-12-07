import request from 'supertest';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 24);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('platform admin', () => {
  it('keeps brand owners out of admin routes', async () => {
    const res = await request(ctx.http()).get('/v1/admin/settings').set(headers(seed.ownerToken, seed.brandId));
    expect(res.status).toBe(403);
    expect((await request(ctx.http()).get('/v1/admin/settings')).status).toBe(401);
  });

  it('returns the default settings', async () => {
    const res = await request(ctx.http()).get('/v1/admin/settings').set(admin());
    expect(res.status).toBe(200);
    expect(res.body.tiers).toHaveLength(3);
    expect(res.body.features).toMatchObject({ chat: false, supportTicketSystem: false });
    expect(res.body.discovery.pageSize).toBe(20);
  });

  it('validates tier thresholds before saving', async () => {
    const bad = await request(ctx.http())
      .put('/v1/admin/settings/tiers')
      .set(admin())
      .send([{ name: 'A', minCredibilityScore: 120, minFollowers: -1, minEngagementRate: 0 }]);
    expect(bad.status).toBe(400);
    const duplicate = await request(ctx.http())
      .put('/v1/admin/settings/tiers')
      .set(admin())
      .send([
        { name: 'A', minCredibilityScore: 80, minFollowers: 1000, minEngagementRate: 1 },
        { name: 'A', minCredibilityScore: 10, minFollowers: 10, minEngagementRate: 0 },
      ]);
    expect(duplicate.status).toBe(400);
    const unknown = await request(ctx.http()).put('/v1/admin/settings/nope').set(admin()).send({});
    expect(unknown.status).toBe(400);
  });

  it('saves valid tiers', async () => {
    const tiers = [
      { name: 'A', minCredibilityScore: 85, minFollowers: 200000, minEngagementRate: 3.5 },
      { name: 'B', minCredibilityScore: 65, minFollowers: 50000, minEngagementRate: 2 },
      { name: 'C', minCredibilityScore: 0, minFollowers: 0, minEngagementRate: 0 },
    ];
    const res = await request(ctx.http()).put('/v1/admin/settings/tiers').set(admin()).send(tiers);
    expect(res.status).toBe(200);
    const reread = await request(ctx.http()).get('/v1/admin/settings').set(admin());
    expect(reread.body.tiers).toEqual(tiers);
  });

  it('drives the currency list from enabled countries', async () => {
    const before = await request(ctx.http()).get('/v1/public/currencies');
    expect(before.body.currencies).toEqual(['EGP', 'SAR']);

    const off = await request(ctx.http()).patch('/v1/admin/countries/SA').set(admin()).send({ campaignsEnabled: false });
    expect(off.status).toBe(200);
    const after = await request(ctx.http()).get('/v1/public/currencies');
    expect(after.body.currencies).toEqual(['EGP']);

    const signup = await request(ctx.http()).post('/v1/auth/signup').send({
      email: 'sa@example.com',
      password: 'password123',
      fullName: 'Saudi Owner',
      organizationName: 'Org',
      brandName: 'Brand',
      countryCode: 'SA',
    });
    expect(signup.status).toBe(403);

    const empty = await request(ctx.http()).patch('/v1/admin/countries/SA').set(admin()).send({});
    expect(empty.status).toBe(400);

    await request(ctx.http()).patch('/v1/admin/countries/SA').set(admin()).send({ campaignsEnabled: true });
    const restored = await request(ctx.http()).get('/v1/public/currencies');
    expect(restored.body.currencies).toEqual(['EGP', 'SAR']);
  });
});
