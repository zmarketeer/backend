import { readFileSync } from 'node:fs';
import { asc, eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '../src/db/db.js';
import { createSeededTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * The categories table: the ten rows, both titles, and the two promises the constant could not make.
 *
 * The constant made an unknown code impossible and a corrected label impossible without a deploy. The table has to
 * earn both explicitly, so the tests below are about the seed not overwriting a corrected title, an unknown code
 * being refused by name, and the read path serving the titles from the rows.
 */
let ctx: TestCtx;
let env: Awaited<ReturnType<typeof seededContext>>;

/** The seed statement as the migration ships it - the insert, not the guarded create. */
function seedStatement() {
  const file = readFileSync(new URL('../drizzle/0095_categories.sql', import.meta.url), 'utf8');
  const start = file.toUpperCase().indexOf('INSERT INTO "CATEGORIES"');
  if (start < 0) throw new Error('the migration has no seed statement');
  return file.slice(start);
}

const rows = () => ctx.db.select().from(schema.categories).orderBy(asc(schema.categories.sortOrder));
const codes = async () => (await rows()).map((row) => row.code);

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

beforeAll(async () => {
  ({ ctx: ctx, seed: env } = await createSeededTestApp());
}, 120_000);

afterAll(async () => {
  await ctx.close();
});

describe('the taxonomy read', () => {
  it('serves every category with both titles, in sort order', async () => {
    const res = await request(ctx.http()).get('/v1/public/taxonomy');
    expect(res.status).toBe(200);
    const body = res.body as {
      categories: { code: string; labelAr: string; labelEn: string; parentCode: string | null }[];
      contentProfiles: { code: string; labelAr: string }[];
    };

    expect(body.categories).toHaveLength(10);
    // Order is the data, not the array: FASHION is 10 and ENTERTAINMENT is 100.
    expect(body.categories.map((c) => c.code)).toEqual([
      'FASHION',
      'BEAUTY',
      'FOOD',
      'TRAVEL',
      'TECH',
      'FITNESS',
      'PARENTING',
      'AUTOMOTIVE',
      'HOME',
      'ENTERTAINMENT',
    ]);
    expect(body.categories.find((c) => c.code === 'FASHION')).toEqual({
      code: 'FASHION',
      labelAr: 'أزياء',
      labelEn: 'Fashion',
      parentCode: null,
    });
    // No title is ever empty: a blank cell on an English screen is what a nullable title buys.
    for (const category of body.categories) {
      expect(category.labelAr.length).toBeGreaterThan(0);
      expect(category.labelEn.length).toBeGreaterThan(0);
    }
    // The shape every screen already reads is still there.
    expect(body.contentProfiles.length).toBeGreaterThan(0);
    expect(Object.keys(body.contentProfiles[0]).sort()).toEqual(['code', 'labelAr']);
  });

  it('reads the titles from the table, not from the constant', async () => {
    await ctx.db.update(schema.categories).set({ titleEn: 'Style' }).where(eq(schema.categories.code, 'FASHION'));
    const res = await request(ctx.http()).get('/v1/public/taxonomy');
    const body = res.body as { categories: { code: string; labelEn: string }[] };
    expect(body.categories.find((c) => c.code === 'FASHION')?.labelEn).toBe('Style');
    await ctx.db.update(schema.categories).set({ titleEn: 'Fashion' }).where(eq(schema.categories.code, 'FASHION'));
  });

  it('stops offering a retired category without deleting it', async () => {
    await ctx.db.update(schema.categories).set({ isActive: false }).where(eq(schema.categories.code, 'HOME'));
    const res = await request(ctx.http()).get('/v1/public/taxonomy');
    const body = res.body as { categories: { code: string }[] };
    expect(body.categories.map((c) => c.code)).not.toContain('HOME');
    // Still a row: the profiles that carry the code keep reading it.
    expect(await codes()).toContain('HOME');
    await ctx.db.update(schema.categories).set({ isActive: true }).where(eq(schema.categories.code, 'HOME'));
  });
});

describe('the seed', () => {
  it('is idempotent and never overwrites a corrected title', async () => {
    // A title corrected by hand, the way the table is meant to be corrected.
    await ctx.db.update(schema.categories).set({ titleEn: 'Style' }).where(eq(schema.categories.code, 'FASHION'));

    await ctx.db.execute(sql.raw(seedStatement()));

    const after = await rows();
    expect(after).toHaveLength(10);
    // The seed inserts what is missing and touches nothing that exists.
    expect(after.find((row) => row.code === 'FASHION')?.titleEn).toBe('Style');
    await ctx.db.update(schema.categories).set({ titleEn: 'Fashion' }).where(eq(schema.categories.code, 'FASHION'));
  });
});

describe('choosing a category', () => {
  const patch = (body: unknown) => request(ctx.http()).patch('/v1/influencer/me').set(auth(env.influencerToken)).send(body as object);

  it('refuses an unknown code and names it', async () => {
    const res = await patch({ categories: ['FASHION', 'NOT_A_CATEGORY'] });
    expect(res.status).toBe(400);
    const text = JSON.stringify(res.body);
    expect(text).toContain('NOT_A_CATEGORY');
    // The known code is not in the complaint: the message names what is wrong, not the whole list.
    expect(text).not.toContain('FASHION');
  });

  it('accepts a known code and stores it', async () => {
    const res = await patch({ categories: ['FASHION', 'BEAUTY'] });
    expect(res.status).toBe(200);
    const [row] = await ctx.db.select().from(schema.influencers).where(eq(schema.influencers.id, env.influencerProfileId));
    expect(row.categories).toEqual(['FASHION', 'BEAUTY']);
  });

  it('refuses a retired code for a new selection but keeps one already held', async () => {
    await ctx.db.update(schema.categories).set({ isActive: false }).where(eq(schema.categories.code, 'BEAUTY'));
    // The profile carries FASHION only, so asking for BEAUTY is a new selection of a retired category.
    await ctx.db.update(schema.influencers).set({ categories: ['FASHION'] }).where(eq(schema.influencers.id, env.influencerProfileId));
    const refused = await patch({ categories: ['FASHION', 'BEAUTY', 'HOME'] });
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toContain('BEAUTY');

    // The profile carries BEAUTY, so saving it again is not a new selection and must not lose it.
    await ctx.db.update(schema.influencers).set({ categories: ['BEAUTY'] }).where(eq(schema.influencers.id, env.influencerProfileId));
    const kept = await patch({ categories: ['BEAUTY', 'HOME'] });
    expect(kept.status).toBe(200);
    const [row] = await ctx.db.select().from(schema.influencers).where(eq(schema.influencers.id, env.influencerProfileId));
    expect(row.categories).toEqual(['BEAUTY', 'HOME']);

    await ctx.db.update(schema.categories).set({ isActive: true }).where(eq(schema.categories.code, 'BEAUTY'));
  });
});

describe('the settings list', () => {
  it('serves the active codes from the table', async () => {
    const res = await request(ctx.http()).get('/v1/admin/taxonomies').set(auth(env.adminToken));
    expect(res.status).toBe(200);
    const body = res.body as { categories: string[]; contentProfiles: string[] };
    expect(body.categories).toEqual(await codes());
    expect(body.contentProfiles.length).toBeGreaterThan(0);
  });
});
