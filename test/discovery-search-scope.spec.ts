import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';

/**
 * What the search box reaches.
 *
 * The drawing's box promises «مبدعين، @حسابات، أو مجالات» - people, handles and fields - and the route
 * only read the display name. These are the two things a brand actually types besides a name: a handle
 * copied out of a conversation, and the category it reads on screen. Both used to come back empty, which
 * reads as a broken screen rather than a narrow search.
 */

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const h = () => headers(seed.ownerToken, seed.brandId);

let probeId: string;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 24);
  probeId = await probe();
}, 120000);
afterAll(async () => {
  await ctx.close();
});

const search = (body: unknown) => request(ctx.http()).post('/v1/brand/influencers/search').set(h()).send(body as never);
const facets = (body: unknown) => request(ctx.http()).post('/v1/brand/influencers/facets').set(h()).send(body as never);

/** One profile, approved and visible, with the account and categories the test needs. */
async function probe() {
  const [row] = await ctx.db
    .select()
    .from(schema.influencers)
    .where(eq(schema.influencers.approvalStatus, 'APPROVED'))
    .limit(1);
  await ctx.db.update(schema.influencers).set({ isVisible: true, categories: ['FOOD'] }).where(eq(schema.influencers.id, row.id));
  await ctx.db
    .insert(schema.influencerAccounts)
    .values({ influencerId: row.id, platform: 'INSTAGRAM', handle: 'probe_handle_zz', status: 'VERIFIED' })
    .onConflictDoNothing();
  await ctx.db
    .insert(schema.influencerAccounts)
    .values({ influencerId: row.id, platform: 'TIKTOK', handle: 'probe_pending_zz', status: 'PENDING' })
    .onConflictDoNothing();
  return row.id;
}

describe('the search box reaches a handle and a category, not only a name', () => {
  it('finds her by a verified handle, with the @ the placeholder invites and without it', async () => {
    const id = probeId;
    for (const q of ['probe_handle_zz', '@probe_handle_zz']) {
      const res = await search({ q, pageSize: 100 });
      expect(res.status).toBe(201);
      expect((res.body.items as any[]).map((row) => row.id)).toContain(id);
    }
  });

  it('does not reach a handle nobody verified', async () => {
    const res = await search({ q: 'probe_pending_zz', pageSize: 100 });
    expect(res.status).toBe(201);
    expect(res.body.total).toBe(0);
  });

  it('finds her by the category title she carries, and by its code', async () => {
    const id = probeId;
    for (const q of ['طعام', 'FOOD']) {
      const res = await search({ q, pageSize: 100 });
      expect(res.status).toBe(201);
      const rows = res.body.items as any[];
      expect(rows.map((row) => row.id)).toContain(id);
      // Everything returned carries that category: the search narrows, it does not widen the set.
      expect(rows.every((row) => (row.categories as string[]).includes('FOOD'))).toBe(true);
    }
  });

  it('counts the same set the list shows', async () => {
    const list = await search({ q: 'probe_handle_zz', pageSize: 100 });
    const rail = await facets({ q: 'probe_handle_zz' });
    expect(rail.status).toBe(201);
    expect(rail.body.total).toBe(list.body.total);
  });
});
