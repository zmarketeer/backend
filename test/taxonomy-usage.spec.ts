import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { TAXONOMIES } from '../src/common/taxonomy.js';

/**
 * The taxonomy table's usage column, in one answer.
 *
 * The console draws a count beside every row of its taxonomy table. Asking per code is one request per row, and a
 * number assembled from N requests is a number that renders as zero when one of them fails - so the count is
 * computed here, and a zero means nobody uses the code.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const asAdmin = () => ({ Authorization: `Bearer ${seed.adminToken}` });
const asBrand = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
}, 240_000);
afterAll(async () => {
  await ctx.close();
});

describe('taxonomy usage', () => {
  it('answers every category and content profile with its count, in one response', async () => {
    const res = await request(ctx.http()).get('/v1/admin/taxonomies/usage').set(asAdmin());
    expect(res.status).toBe(200);

    const listed = await ctx.db.select({ code: schema.categories.code }).from(schema.categories);
    const returned = (res.body.categories as { code: string }[]).map((row) => row.code);
    // Every listed category is there: a row missing from a usage table is a row a screen cannot draw.
    for (const row of listed) expect(returned).toContain(row.code);
    for (const entry of TAXONOMIES.contentProfiles) {
      expect((res.body.contentProfiles as { code: string }[]).map((r) => r.code)).toContain(entry.code);
    }
    // And every count is a number, never null: the whole point is that the console has nothing to compute.
    for (const row of [...res.body.categories, ...res.body.contentProfiles]) {
      expect(typeof row.profiles).toBe('number');
      expect(row.inTaxonomy).toBe(true);
    }
  });

  it('counts the profiles that carry each code, and says zero only when nobody does', async () => {
    // The fixture is emptied first so the figures are exact rather than "at least": one profile carries FASHION and
    // TECH, and nobody carries AUTOMOTIVE or BEAUTY.
    await ctx.db.update(schema.influencers).set({ categories: [], contentProfile: [] });
    await ctx.db
      .update(schema.influencers)
      .set({ categories: ['FASHION', 'TECH'], contentProfile: ['REVIEWS'] })
      .where(eq(schema.influencers.id, seed.influencerProfileId));

    const res = await request(ctx.http()).get('/v1/admin/taxonomies/usage').set(asAdmin());
    expect(res.status).toBe(200);
    const byCode = new Map((res.body.categories as { code: string; profiles: number }[]).map((r) => [r.code, r.profiles]));
    expect(byCode.get('FASHION')).toBe(1);
    expect(byCode.get('TECH')).toBe(1);
    // A listed code nobody carries is a zero - a reading, not a missing answer.
    expect(byCode.get('AUTOMOTIVE')).toBe(0);
    expect(byCode.get('BEAUTY')).toBe(0);

    const profiles = new Map((res.body.contentProfiles as { code: string; profiles: number }[]).map((r) => [r.code, r.profiles]));
    expect(profiles.get('REVIEWS')).toBe(1);
    expect(profiles.get('RECIPES')).toBe(0);
  });

  it('shows a code the data carries and the taxonomy does not, instead of leaving it out', async () => {
    // A profile that carries a code the platform no longer lists: the table has to be able to say so.
    await ctx.db
      .update(schema.influencers)
      .set({ categories: ['FASHION', 'LEGACY_CODE'] })
      .where(eq(schema.influencers.id, seed.influencerProfileId));

    const res = await request(ctx.http()).get('/v1/admin/taxonomies/usage').set(asAdmin());
    const stray = (res.body.categories as { code: string; profiles: number; inTaxonomy: boolean }[]).find(
      (row) => row.code === 'LEGACY_CODE',
    );
    expect(stray).toBeTruthy();
    expect(stray!.inTaxonomy).toBe(false);
    expect(stray!.profiles).toBeGreaterThanOrEqual(1);

    // The fixture is shared: the code is taken back out so the next case reads a clean table.
    await ctx.db.update(schema.influencers).set({ categories: [] }).where(inArray(schema.influencers.id, [seed.influencerProfileId]));
  });

  it('refuses a caller who is not a platform admin', async () => {
    expect((await request(ctx.http()).get('/v1/admin/taxonomies/usage')).status).toBe(401);
    expect((await request(ctx.http()).get('/v1/admin/taxonomies/usage').set(asBrand())).status).toBe(403);
  });
});
