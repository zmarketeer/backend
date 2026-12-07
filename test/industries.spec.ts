import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 8);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('industry taxonomy', () => {
  it('returns the configured list with codes and Arabic labels', async () => {
    const res = await request(ctx.http()).get('/v1/brand/industries').set(brand());
    expect(res.status).toBe(200);
    expect(res.body).toEqual(
      expect.arrayContaining([
        { code: 'FURNITURE_HOME', labelAr: 'أثاث ومنزل' },
        { code: 'FOOD_BEVERAGE', labelAr: 'أغذية ومشروبات' },
        { code: 'BEAUTY_CARE', labelAr: 'تجميل وعناية' },
      ]),
    );
    expect(res.body.every((row: any) => /^[A-Z][A-Z0-9_]*$/.test(row.code))).toBe(true);
  });

  it('seeds the brands on a code, and reports the label beside it', async () => {
    const [row] = await ctx.db.select().from(schema.brands).where(eq(schema.brands.id, seed.brandId));
    expect(row.industry).toBe('FURNITURE_HOME');
    const mine = await request(ctx.http()).get('/v1/me/brands').set({ Authorization: `Bearer ${seed.ownerToken}` });
    const brand = mine.body.find((b: any) => b.id === seed.brandId);
    expect(brand).toMatchObject({ industry: 'FURNITURE_HOME', industryLabelAr: 'أثاث ومنزل' });
  });

  it('refuses a sector that is not on the list, and keeps the stored one', async () => {
    const bad = await request(ctx.http()).patch('/v1/brand/profile').set(brand()).send({ industry: 'FOOD' });
    expect(bad.status).toBe(400);
    const [row] = await ctx.db.select().from(schema.brands).where(eq(schema.brands.id, seed.brandId));
    expect(row.industry).toBe('FURNITURE_HOME');
  });

  it('stores a sector from the list and returns its label', async () => {
    const ok = await request(ctx.http()).patch('/v1/brand/profile').set(brand()).send({ industry: 'BEAUTY_CARE' });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ industry: 'BEAUTY_CARE', industryLabelAr: 'تجميل وعناية' });
    const [row] = await ctx.db.select().from(schema.brands).where(eq(schema.brands.id, seed.brandId));
    expect(row.industry).toBe('BEAUTY_CARE');
  });

  it('stores the handle without an @ and returns it on the brand list', async () => {
    const ok = await request(ctx.http()).patch('/v1/brand/profile').set(brand()).send({ socialHandle: '@nilehome' });
    expect(ok.status).toBe(200);
    expect(ok.body.socialHandle).toBe('nilehome');
    const mine = await request(ctx.http()).get('/v1/me/brands').set({ Authorization: `Bearer ${seed.ownerToken}` });
    expect(mine.body.find((b: any) => b.id === seed.brandId).socialHandle).toBe('nilehome');
  });

  it('clears the handle when it is set to null, and refuses an empty update', async () => {
    await request(ctx.http()).patch('/v1/brand/profile').set(brand()).send({ socialHandle: 'nilehome' });
    const cleared = await request(ctx.http()).patch('/v1/brand/profile').set(brand()).send({ socialHandle: null });
    expect(cleared.body.socialHandle).toBeNull();
    const empty = await request(ctx.http()).patch('/v1/brand/profile').set(brand()).send({});
    expect(empty.status).toBe(400);
  });

  it('keeps the list away from a brand staff role', async () => {
    const res = await request(ctx.http()).patch('/v1/brand/profile').set(headers(seed.staffToken, seed.brandId)).send({ industry: 'FOOD_BEVERAGE' });
    expect(res.status).toBe(403);
  });

  it('accepts the Arabic label as input and stores its code', async () => {
    const res = await request(ctx.http()).patch('/v1/brand/profile').set(brand()).send({ industry: 'أغذية ومشروبات' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ industry: 'FOOD_BEVERAGE', industryLabelAr: 'أغذية ومشروبات' });
    const [row] = await ctx.db.select().from(schema.brands).where(eq(schema.brands.id, seed.brandId));
    expect(row.industry).toBe('FOOD_BEVERAGE');
  });
});
