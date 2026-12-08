import request from 'supertest';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 8);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('the member list order', () => {
  it('puts the owner first and the rest by name, so the list does not reshuffle', async () => {
    const first = await request(ctx.http()).get('/v1/brand/team/members').set(headers(seed.ownerToken, seed.brandId));
    const second = await request(ctx.http()).get('/v1/brand/team/members').set(headers(seed.ownerToken, seed.brandId));
    expect(first.status).toBe(200);
    expect(first.body.items.map((m: any) => m.memberId)).toEqual(second.body.items.map((m: any) => m.memberId));
    expect(first.body.items[0].role).toBe('ORG_OWNER');

    expect(first.body.total).toBe(first.body.items.length);
    const others = first.body.items.slice(1).map((m: any) => m.fullName);
    expect(others).toEqual([...others].sort((a: string, b: string) => a.localeCompare(b)));
  });
});
