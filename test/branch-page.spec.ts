import request from 'supertest';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const h = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('the branch list page', () => {
  it('answers one page with the count, and each row carries the card counts', async () => {
    const all = await request(ctx.http()).get('/v1/brand/branches').set(h());
    expect(all.status).toBe(200);
    const total = all.body.length;
    expect(total).toBeGreaterThan(1);

    const first = await request(ctx.http()).get('/v1/brand/branches/search?pageSize=1&page=1').set(h());
    expect(first.status).toBe(200);
    expect(first.body.total).toBe(total);
    expect(first.body.limit).toBe(1);
    expect(first.body.items).toHaveLength(1);
    expect(first.body.items[0]).toMatchObject({
      openDays: expect.any(Number),
      staffCount: expect.any(Number),
      activeCampaigns: expect.any(Number),
    });

    // The default branch leads the list, and the second page is a different branch.
    expect(first.body.items[0].isDefault).toBe(true);
    const second = await request(ctx.http()).get('/v1/brand/branches/search?pageSize=1&page=2').set(h());
    expect(second.body.total).toBe(total);
    expect(second.body.items[0].id).not.toBe(first.body.items[0].id);

    // Every branch appears exactly once across the pages: no row repeated at a boundary.
    const ids: string[] = [];
    for (let page = 1; page <= total; page += 1) {
      const res = await request(ctx.http()).get(`/v1/brand/branches/search?pageSize=1&page=${page}`).set(h());
      ids.push(...res.body.items.map((branch: any) => branch.id));
    }
    expect(new Set(ids).size).toBe(total);
  });

  it('filters by name or city, and the count describes the filtered list', async () => {
    const all = await request(ctx.http()).get('/v1/brand/branches').set(h());
    const name: string = all.body[0].name;
    const res = await request(ctx.http()).get(`/v1/brand/branches/search?q=${encodeURIComponent(name)}`).set(h());
    expect(res.status).toBe(200);
    expect(res.body.items.length).toBeGreaterThan(0);
    expect(res.body.items.every((branch: any) => branch.name === name || branch.city === name)).toBe(true);
    expect(res.body.total).toBe(res.body.items.length);
  });

  it('keeps the array route, which the pickers need in full', async () => {
    const res = await request(ctx.http()).get('/v1/brand/branches').set(h());
    expect(Array.isArray(res.body)).toBe(true);
  });
});
