import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { and, eq } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import * as schema from '../src/db/schema/index.js';

/**
 * The reads the console batch needed, each held to the thing that goes wrong with it.
 *
 * A filter that runs in the page but not in the count draws a total for a different set than the rows
 * under it; a queue row that has to open a profile per row is a profile read per row; a brand detail
 * that answers an unknown id with an empty body draws a blank page instead of a not-found.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
}, 120000);

afterAll(async () => {
  await ctx.close();
});

describe('a branch phone', () => {
  it('is written by the brand and read back by the console, on the row and on the detail', async () => {
    const branchId = seed.branchIds[0];
    const phone = '+20 100 123 4567';
    const patched = await request(ctx.http())
      .patch(`/v1/brand/branches/${branchId}`)
      .set(headers(seed.ownerToken, seed.brandId))
      .send({ phone });
    expect(patched.status).toBe(200);
    // The brand read returns what it just accepted rather than dropping the field on the way back.
    expect(patched.body.phone).toBe(phone);

    const detail = await request(ctx.http()).get(`/v1/admin/branches/${branchId}`).set(admin());
    expect(detail.status).toBe(200);
    expect(detail.body.phone).toBe(phone);

    const list = await request(ctx.http()).get('/v1/admin/branches?pageSize=100').set(admin());
    expect(list.status).toBe(200);
    const row = (list.body.items as { id: string; phone: string | null; brandId: string }[]).find((r) => r.id === branchId);
    expect(row?.phone).toBe(phone);
    // The branch row names its brand by id, so the console can group branches under a brand without matching
    // a name string - two brands in one organisation can share a name, and a rename moves nothing.
    expect(row?.brandId).toBe(seed.brandId);
  });

  it('stays null for a branch that never had one, rather than an empty string', async () => {
    const other = seed.branchIds[1];
    const detail = await request(ctx.http()).get(`/v1/admin/branches/${other}`).set(admin());
    expect(detail.status).toBe(200);
    expect(detail.body.phone).toBeNull();
  });
});

describe('the brand detail', () => {
  it('returns the sector, the handle, the registration date and the counts', async () => {
    const res = await request(ctx.http()).get(`/v1/admin/brands/${seed.brandId}`).set(admin());
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(seed.brandId);
    expect(res.body).toHaveProperty('industry');
    expect(res.body).toHaveProperty('socialHandle');
    expect(res.body.branchCount).toBeGreaterThanOrEqual(1);
    expect(res.body.organizationName).toBeTruthy();
    expect(res.body.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('answers 404 for a brand that is not there, and 400 for an id that is not one', async () => {
    expect((await request(ctx.http()).get('/v1/admin/brands/00000000-0000-4000-8000-000000000000').set(admin())).status).toBe(404);
    expect((await request(ctx.http()).get('/v1/admin/brands/not-a-uuid').set(admin())).status).toBe(400);
  });
});

describe('the brand industry filter', () => {
  it('narrows the page and the total to the same set', async () => {
    const [brand] = await ctx.db.select().from(schema.brands).where(eq(schema.brands.id, seed.brandId));
    await ctx.db.update(schema.brands).set({ industry: 'BEAUTY' }).where(eq(schema.brands.id, brand.id));
    // A second brand on another sector, so a filter that ignores the value would return both.
    await ctx.db.update(schema.brands).set({ industry: 'RETAIL' }).where(eq(schema.brands.id, seed.mixedCurrencyBrandId));

    const all = await request(ctx.http()).get('/v1/admin/brands?pageSize=100').set(admin());
    expect(all.body.total).toBeGreaterThan(1);

    const filtered = await request(ctx.http()).get('/v1/admin/brands?pageSize=100&industry=BEAUTY').set(admin());
    expect(filtered.status).toBe(200);
    expect(filtered.body.items.map((b: { id: string }) => b.id)).toEqual([brand.id]);
    // The count is over the filtered set, not over every brand.
    expect(filtered.body.total).toBe(1);
  });

  it('answers an unknown code with an empty page and a zero total', async () => {
    const res = await request(ctx.http()).get('/v1/admin/brands?industry=NO_SUCH_INDUSTRY').set(admin());
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([]);
    expect(res.body.total).toBe(0);
  });
});

describe('the influencer filters', () => {
  it('narrows by content profile, with the count matching the page', async () => {
    await ctx.db.update(schema.influencers).set({ contentProfile: ['LIFESTYLE'] }).where(eq(schema.influencers.id, seed.influencerProfileId));

    const filtered = await request(ctx.http()).get('/v1/admin/influencers?pageSize=100&contentProfile=LIFESTYLE').set(admin());
    expect(filtered.status).toBe(200);
    const ids = filtered.body.items.map((i: { id: string }) => i.id);
    expect(ids).toContain(seed.influencerProfileId);
    expect(filtered.body.total).toBe(ids.length);

    const none = await request(ctx.http()).get('/v1/admin/influencers?pageSize=100&contentProfile=NO_SUCH_CODE').set(admin());
    expect(none.body.items).toEqual([]);
    expect(none.body.total).toBe(0);
  });

  it('returns an empty page and zero total for an unknown platform code', async () => {
    const res = await request(ctx.http()).get('/v1/admin/influencers?platform=NO_SUCH_PLATFORM').set(admin());
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([]);
    expect(res.body.total).toBe(0);
  });

  it('narrows by platform to the people who have an account there', async () => {
    const [account] = await ctx.db
      .insert(schema.influencerAccounts)
      .values({ influencerId: seed.influencerProfileId, platform: 'TIKTOK', handle: 'batch-reads', followers: 100 })
      .returning();

    const all = await request(ctx.http()).get('/v1/admin/influencers?pageSize=100').set(admin());
    const filtered = await request(ctx.http()).get('/v1/admin/influencers?pageSize=100&platform=TIKTOK').set(admin());
    expect(filtered.status).toBe(200);
    const ids = filtered.body.items.map((i: { id: string }) => i.id);
    expect(ids).toContain(account.influencerId);
    expect(filtered.body.total).toBe(ids.length);
    const beyond = await request(ctx.http()).get('/v1/admin/influencers?page=999&pageSize=100&platform=TIKTOK').set(admin());
    expect(beyond.status).toBe(200);
    expect(beyond.body.items).toEqual([]);
    expect(beyond.body.total).toBe(ids.length);
    // One profile with no TikTok account, made so on purpose: a filter that ignored the value would
    // return her too, and this would fail.
    const stranger = (all.body.items as { id: string }[]).find((i) => i.id !== account.influencerId);
    expect(stranger).toBeTruthy();
    await ctx.db
      .delete(schema.influencerAccounts)
      .where(and(eq(schema.influencerAccounts.influencerId, stranger!.id), eq(schema.influencerAccounts.platform, 'TIKTOK')));
    const again = await request(ctx.http()).get('/v1/admin/influencers?pageSize=100&platform=TIKTOK').set(admin());
    expect((again.body.items as { id: string }[]).map((i) => i.id)).not.toContain(stranger!.id);
  });
});

describe('the verification queue row', () => {
  it('carries her country and her platforms without a profile read per row', async () => {
    await ctx.db
      .update(schema.influencers)
      .set({ countryCode: 'EG' })
      .where(eq(schema.influencers.id, seed.influencerProfileId));
    await ctx.db
      .insert(schema.influencerAccounts)
      .values({ influencerId: seed.influencerProfileId, platform: 'INSTAGRAM', handle: 'queue-row', followers: 50 });
    await ctx.db.insert(schema.verificationRequests).values({ influencerId: seed.influencerProfileId, status: 'PENDING' });

    const res = await request(ctx.http()).get('/v1/admin/verification-requests?status=PENDING').set(admin());
    expect(res.status).toBe(200);
    const row = (res.body.items as { influencerId: string; countryCode: string | null; platforms: string[] }[]).find(
      (r) => r.influencerId === seed.influencerProfileId,
    );
    expect(row).toBeTruthy();
    expect(row!.countryCode).toBe('EG');
    expect(Array.isArray(row!.platforms)).toBe(true);
    expect(row!.platforms).toContain('INSTAGRAM');
  });
});
