import request from 'supertest';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';

/**
 * The discovery screen's saved filters.
 *
 * A saved filter is the screen's own address, stored so the screen can rebuild it. These cases pin the
 * three things that make that safe: only known keys are kept, a name is unique inside a brand, and one
 * brand cannot see or delete another's.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);
const otherBrand = () => headers(seed.glowOwnerToken, seed.mixedCurrencyBrandId);

const create = (body: Record<string, unknown>, as = brand()) =>
  request(ctx.http()).post('/v1/brand/saved-filters').set(as).send(body);
const list = (as = brand()) => request(ctx.http()).get('/v1/brand/saved-filters').set(as);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 3);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('saved filters', () => {
  it('saves the current filter and lists it back with its conditions', async () => {
    const created = await create({ name: '  مؤثرو التقنية - الرياض ', params: { category: 'TECH', city: 'الرياض', platform: 'INSTAGRAM' } });
    if (created.status !== 201) console.log('CREATE_BODY', JSON.stringify(created.body));
    expect(created.status).toBe(201);
    // Trimmed on the way in: the name is what a person reads back in the bar.
    expect(created.body.name).toBe('مؤثرو التقنية - الرياض');
    expect(created.body.params).toMatchObject({ category: 'TECH', city: 'الرياض', platform: 'INSTAGRAM' });

    const listed = await list();
    expect(listed.status).toBe(200);
    expect(listed.body.filters.map((f: any) => f.name)).toContain('مؤثرو التقنية - الرياض');
  });

  it('refuses a second filter with the same name inside one brand', async () => {
    const again = await create({ name: 'مؤثرو التقنية - الرياض', params: { city: 'جدة' } });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('SAVED_FILTER_NAME_TAKEN');
  });

  it('refuses a condition the screen does not have, and an empty filter', async () => {
    const unknown = await create({ name: 'غريب', params: { campaignBudget: '5000' } });
    expect(unknown.status).toBe(400);
    const empty = await create({ name: 'فاضي', params: {} });
    expect(empty.status).toBe(400);
  });

  // The rail's demographics section. These three keys were accepted by the search endpoint long before the
  // screen drew them, so the whitelist has to carry them or a filter a brand can see on screen is refused
  // the moment it is saved.
  it('keeps a filter that carries the demographics section', async () => {
    const created = await create({ name: 'شباب الرياض', params: { gender: 'FEMALE', minAge: '22', maxAge: '34', city: 'الرياض' } });
    expect(created.status).toBe(201);
    expect(created.body.params).toMatchObject({ gender: 'FEMALE', minAge: '22', maxAge: '34' });
  });

  it('keeps one brand out of another brand\'s filters, including the delete', async () => {
    const created = await create({ name: 'فلتر براند تاني', params: { city: 'دبي' } }, otherBrand());
    expect(created.status).toBe(201);

    const mine = await list();
    expect(mine.body.filters.map((f: any) => f.name)).not.toContain('فلتر براند تاني');

    const stolen = await request(ctx.http()).delete(`/v1/brand/saved-filters/${created.body.id}`).set(brand());
    expect(stolen.status).toBe(404);
    const stillThere = await list(otherBrand());
    expect(stillThere.body.filters.map((f: any) => f.name)).toContain('فلتر براند تاني');
  });

  it('deletes one it owns', async () => {
    const created = await create({ name: 'هيتشال', params: { verified: 'true' } });
    const removed = await request(ctx.http()).delete(`/v1/brand/saved-filters/${created.body.id}`).set(brand());
    expect(removed.status).toBe(200);
    expect(removed.body.deleted).toBe(true);
    const after = await list();
    expect(after.body.filters.map((f: any) => f.name)).not.toContain('هيتشال');
  });
});
