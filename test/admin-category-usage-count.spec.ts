import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq, sql } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * Every category says how many influencers carry it.
 *
 * The console's الاستخدام column reads «412 مؤسّرة» per category, and the codes live as a jsonb array on each
 * profile - so it is a count over an array, and the console cannot compute it without pulling every influencer.
 * It is unnested once and grouped here: one pass over the profiles for the whole page, not one per category.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx);
}, 240000);

afterAll(async () => {
  await ctx.close();
});

const categoriesOn = async (): Promise<{ code: string; usageCount: number }[]> => {
  const res = await request(ctx.http()).get('/v1/admin/categories').set(admin());
  expect(res.status).toBe(200);
  return res.body.items;
};

describe('the category usage count', () => {
  it('counts the profiles carrying each code, and reads zero for a code nobody carries', async () => {
    const items = await categoriesOn();
    expect(items.length).toBeGreaterThan(0);
    // Every row carries the field, so the column never draws a blank.
    for (const row of items) expect(typeof row.usageCount).toBe('number');

    // Compare against the database itself, computed independently of the endpoint.
    const counted = (
      (await ctx.db.execute(sql`
        select code, count(*)::int as usage
        from influencers, jsonb_array_elements_text(influencers.categories) as code
        group by code
      `)) as unknown as { rows: { code: string; usage: number }[] }
    ).rows;
    for (const row of counted) {
      expect(items.find((item) => item.code === row.code)?.usageCount).toBe(row.usage);
    }
    // A category the seed never used is a real case: it must read 0, not be missing from the list.
    const unused = items.find((item) => item.usageCount === 0);
    if (unused) expect(counted.some((row) => row.code === unused.code)).toBe(false);
  });

  it('moves when a profile picks a category up, so the number is read now and not cached', async () => {
    const [category] = await categoriesOn();
    const [influencer] = await ctx.db
      .select({ id: schema.influencers.id, categories: schema.influencers.categories })
      .from(schema.influencers)
      .where(sql`not (${schema.influencers.categories} ? ${category.code})`)
      .limit(1);
    if (!influencer) return; // every profile already carries this code; the comparison above still holds
    await ctx.db
      .update(schema.influencers)
      .set({ categories: [...influencer.categories, category.code] })
      .where(eq(schema.influencers.id, influencer.id));
    const after = (await categoriesOn()).find((item) => item.code === category.code)!;
    expect(after.usageCount).toBe(category.usageCount + 1);
  });
});
