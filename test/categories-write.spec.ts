import request from 'supertest';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '../src/db/db.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * Adding and changing categories through the API, which is what the table was for.
 *
 * Ahmed asked on 17 December for a table with both titles "and no way to add one without a deploy". The table
 * shipped without the write path, so this covers the four things an operator actually does: add one, correct a
 * title, retire one, and move one - plus the two refusals that keep the stored value honest.
 */
let ctx: TestCtx;
let env: Awaited<ReturnType<typeof seededContext>>;

const admin = () => ({ Authorization: `Bearer ${env.adminToken}` });
const row = (code: string) =>
  ctx.db.select().from(schema.categories).where(eq(schema.categories.code, code)).then((rows) => rows[0]);

beforeAll(async () => {
  ctx = await createTestApp();
  env = await seededContext(ctx, 4);
}, 120_000);

afterAll(async () => {
  await ctx.close();
});

describe('adding a category', () => {
  it('adds one with both titles and serves it on the public taxonomy', async () => {
    const res = await request(ctx.http())
      .post('/v1/admin/categories')
      .set(admin())
      .send({ code: 'GAMING', titleAr: 'ألعاب', titleEn: 'Gaming', sortOrder: 110 });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ code: 'GAMING', titleAr: 'ألعاب', titleEn: 'Gaming', parentCode: null, isActive: true });

    const publicRes = await request(ctx.http()).get('/v1/public/taxonomy');
    expect(publicRes.body.categories.map((c: { code: string }) => c.code)).toContain('GAMING');
    expect(publicRes.body.categories.find((c: { code: string }) => c.code === 'GAMING')).toMatchObject({
      labelAr: 'ألعاب',
      labelEn: 'Gaming',
    });
  });

  it('refuses a code that is already a category, and names it', async () => {
    const res = await request(ctx.http())
      .post('/v1/admin/categories')
      .set(admin())
      .send({ code: 'FASHION', titleAr: 'أزياء', titleEn: 'Fashion' });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('FASHION');
  });

  it('refuses an empty title', async () => {
    const res = await request(ctx.http())
      .post('/v1/admin/categories')
      .set(admin())
      .send({ code: 'EMPTYTITLE', titleAr: '  ', titleEn: 'Empty' });
    expect(res.status).toBe(400);
    expect(await row('EMPTYTITLE')).toBeUndefined();
  });

  it('refuses a parent that is not a category, and names it', async () => {
    const res = await request(ctx.http())
      .post('/v1/admin/categories')
      .set(admin())
      .send({ code: 'SUBGAMING', titleAr: 'ألعاب فرعية', titleEn: 'Sub gaming', parentCode: 'NOT_A_CATEGORY' });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('NOT_A_CATEGORY');
    expect(await row('SUBGAMING')).toBeUndefined();
  });

  it('accepts a real parent', async () => {
    const res = await request(ctx.http())
      .post('/v1/admin/categories')
      .set(admin())
      .send({ code: 'ESPORTS', titleAr: 'رياضات إلكترونية', titleEn: 'Esports', parentCode: 'GAMING', sortOrder: 120 });
    expect(res.status).toBe(201);
    expect(res.body.parentCode).toBe('GAMING');
  });
});

describe('changing a category', () => {
  it('corrects a title and the public taxonomy follows', async () => {
    const res = await request(ctx.http()).patch('/v1/admin/categories/GAMING').set(admin()).send({ titleEn: 'Video games' });
    expect(res.status).toBe(200);
    const publicRes = await request(ctx.http()).get('/v1/public/taxonomy');
    expect(publicRes.body.categories.find((c: { code: string }) => c.code === 'GAMING').labelEn).toBe('Video games');
  });

  it('refuses a change to the code outright, and changes nothing', async () => {
    const before = await row('GAMING');
    const res = await request(ctx.http()).patch('/v1/admin/categories/GAMING').set(admin()).send({ code: 'GAMES', titleEn: 'Video games' });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('CATEGORY_CODE_IMMUTABLE');
    // The refused request wrote nothing, not even the title it carried.
    expect(await row('GAMING')).toMatchObject({ code: 'GAMING', titleEn: before.titleEn });
    expect(await row('GAMES')).toBeUndefined();
  });

  it('retires a category that is already in use, and leaves the rows that carry it', async () => {
    // A profile that carries the code, the way a real one does after a campaign.
    await ctx.db.update(schema.influencers).set({ categories: ['GAMING'] }).where(eq(schema.influencers.id, env.influencerProfileId));

    const res = await request(ctx.http()).patch('/v1/admin/categories/GAMING').set(admin()).send({ isActive: false });
    expect(res.status).toBe(200);
    expect(res.body.isActive).toBe(false);

    const publicRes = await request(ctx.http()).get('/v1/public/taxonomy');
    expect(publicRes.body.categories.map((c: { code: string }) => c.code)).not.toContain('GAMING');
    const [profile] = await ctx.db.select().from(schema.influencers).where(eq(schema.influencers.id, env.influencerProfileId));
    expect(profile.categories).toEqual(['GAMING']);
    // Still a row, and still listed for an operator.
    const list = await request(ctx.http()).get('/v1/admin/categories').set(admin());
    expect(list.body.items.map((c: { code: string }) => c.code)).toContain('GAMING');
    await request(ctx.http()).patch('/v1/admin/categories/GAMING').set(admin()).send({ isActive: true });
  });

  it('moves a category in the order a person sees', async () => {
    await request(ctx.http()).patch('/v1/admin/categories/GAMING').set(admin()).send({ sortOrder: 1 });
    const codes = (await ctx.db.select().from(schema.categories).orderBy(asc(schema.categories.sortOrder), asc(schema.categories.code))).map(
      (c) => c.code,
    );
    expect(codes[0]).toBe('GAMING');
    await request(ctx.http()).patch('/v1/admin/categories/GAMING').set(admin()).send({ sortOrder: 110 });
  });

  it('refuses an unknown code, and refuses a cycle', async () => {
    const missing = await request(ctx.http()).patch('/v1/admin/categories/NOPE').set(admin()).send({ titleEn: 'Nope' });
    expect(missing.status).toBe(404);
    expect(JSON.stringify(missing.body)).toContain('NOPE');

    const cycle = await request(ctx.http()).patch('/v1/admin/categories/GAMING').set(admin()).send({ parentCode: 'ESPORTS' });
    expect(cycle.status).toBe(400);
    expect(JSON.stringify(cycle.body)).toContain('ESPORTS');
  });


});
