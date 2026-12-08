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

describe('the team table as one collection', () => {
  it('puts the pending invite after the members and counts both', async () => {
    const members = await request(ctx.http()).get('/v1/brand/team/members?pageSize=50').set(h());
    const memberTotal = members.body.total;
    // The seed ships a pending invite of its own, so the count is taken before this test adds one.
    const before = await request(ctx.http()).get('/v1/brand/team/roster?pageSize=50').set(h());
    expect(before.body.items.some((row: any) => row.kind === 'INVITE')).toBe(true);

    const created = await request(ctx.http())
      .post('/v1/brand/team/invites')
      .set(h())
      .send({ email: 'pending@example.com', role: 'BRANCH_STAFF', branchIds: [seed.branchIds[0]] });
    expect(created.status).toBe(201);

    const roster = await request(ctx.http()).get('/v1/brand/team/roster?pageSize=50').set(h());
    expect(roster.status).toBe(200);
    expect(roster.body.total).toBe(before.body.total + 1);
    expect(roster.body.items).toHaveLength(before.body.total + 1);

    const mine = roster.body.items.find((row: any) => row.email === 'pending@example.com');
    expect(mine).toMatchObject({ kind: 'INVITE', isActive: null, memberId: null });
    expect(mine.branchIds).toEqual([seed.branchIds[0]]);
    // Members come first, then the invites: the screen draws one table in that order.
    const kinds = roster.body.items.map((row: any) => row.kind);
    expect(kinds.slice(0, memberTotal).every((kind: string) => kind === 'MEMBER')).toBe(true);
    expect(kinds.slice(memberTotal).every((kind: string) => kind === 'INVITE')).toBe(true);
    // Every member row carries its branch scope, and empty means every branch.
    expect(roster.body.items.slice(0, memberTotal).every((row: any) => Array.isArray(row.branchIds))).toBe(true);
  });

  it('pages the one collection without repeating or dropping a row', async () => {
    const all = await request(ctx.http()).get('/v1/brand/team/roster?pageSize=50').set(h());
    const total = all.body.total;
    expect(total).toBeGreaterThan(1);
    const ids: string[] = [];
    for (let page = 1; page <= total; page += 1) {
      const res = await request(ctx.http()).get(`/v1/brand/team/roster?pageSize=1&page=${page}`).set(h());
      expect(res.body.total).toBe(total);
      expect(res.body.items).toHaveLength(1);
      ids.push(res.body.items[0].id);
    }
    expect(new Set(ids).size).toBe(total);
  });

  it('narrows to the members when asked, and the count follows the filter', async () => {
    const roster = await request(ctx.http()).get('/v1/brand/team/roster?status=members&pageSize=50').set(h());
    expect(roster.body.items.every((row: any) => row.kind === 'MEMBER')).toBe(true);
    expect(roster.body.total).toBe(roster.body.items.length);
  });
});
