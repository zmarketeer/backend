import request from 'supertest';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

describe('the influencer by id, for the verification review pane', () => {
  it('reads one influencer the queue lists', async () => {
    const list = await request(ctx.http()).get('/v1/admin/influencers?page=1&pageSize=5').set(admin());
    expect(list.status).toBe(200);
    const row = list.body.items[0];
    expect(row).toBeTruthy();

    const one = await request(ctx.http()).get(`/v1/admin/influencers/${row.id}`).set(admin());
    expect(one.status).toBe(200);
    // The same facts the queue carries, and the pane opens on the person it names rather than on a
    // row somebody else had in memory.
    expect(one.body.id).toBe(row.id);
    expect(one.body.displayName).toBe(row.displayName);
    expect(one.body.approvalStatus).toBe(row.approvalStatus);
    expect(Array.isArray(one.body.accounts)).toBe(true);
  });

  it('answers not found for an id that is not an influencer', async () => {
    const res = await request(ctx.http()).get('/v1/admin/influencers/00000000-0000-4000-8000-000000000000').set(admin());
    expect(res.status).toBe(404);
  });

  it('refuses an id that is not a uuid at all', async () => {
    const res = await request(ctx.http()).get('/v1/admin/influencers/not-a-uuid').set(admin());
    expect(res.status).toBe(400);
  });

  it('is admin only', async () => {
    const list = await request(ctx.http()).get('/v1/admin/influencers?page=1&pageSize=1').set(admin());
    const id = list.body.items[0].id;
    const res = await request(ctx.http()).get(`/v1/admin/influencers/${id}`).set({ Authorization: `Bearer ${seed.influencerToken}` });
    expect(res.status).toBe(403);
  });
});
