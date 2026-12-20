import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createSeededTestApp, type TestCtx } from './helpers.js';

/**
 * Adding a country from the console.
 *
 * The matrix could list countries and edit them and had no way to add one, so a new market meant a person with
 * database access. This route is the patch body plus the code: the five billing fields the edit route already
 * takes, and the two names, the currency and the code that identify the row.
 *
 * The code is accepted once and never changed - the matrix keys on it and every link the console draws carries
 * it - and the answer is the same row shape the list serves, so the matrix can name the rate for a country it
 * has just created without a second call.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof createSeededTestApp>>['seed'];
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });
const uniq = () => Math.random().toString(36).slice(2, 6).toUpperCase().slice(0, 2);

beforeAll(async () => {
  ({ ctx, seed } = await createSeededTestApp());
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

/** A code that is two uppercase letters and is not already a row. */
async function freeCode() {
  for (let attempt = 0; attempt < 40; attempt++) {
    const code = uniq();
    if (!/^[A-Z]{2}$/.test(code)) continue;
    const [row] = await ctx.db.select({ code: schema.countries.code }).from(schema.countries).where(eq(schema.countries.code, code));
    if (!row) return code;
  }
  throw new Error('no free country code');
}

const create = (body: Record<string, unknown>) => request(ctx.http()).post('/v1/admin/countries').set(admin()).send(body);

describe('adding a country', () => {
  it('creates the row, answers the list shape, and the list then carries it', async () => {
    const code = await freeCode();
    const res = await create({ code, nameAr: 'بلد جديد', nameEn: 'Newland', currency: 'EGP' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ code, nameAr: 'بلد جديد', nameEn: 'Newland', currency: 'EGP', campaignsEnabled: false });
    // The matrix draws the effective rate and says where it came from, on the row it has just created.
    expect(res.body).toHaveProperty('effectiveFeeRateBp');
    expect(['country', 'global', 'unset']).toContain(res.body.feeRateSource);
    expect(res.body).toHaveProperty('feeRateWarning');

    const list = await request(ctx.http()).get('/v1/admin/countries').set(admin());
    expect(list.status).toBe(200);
    const row = (list.body as { code: string }[]).find((item) => item.code === code);
    expect(row).toBeDefined();
  });

  it('takes the billing fields the edit route takes', async () => {
    const code = await freeCode();
    const res = await create({ code, nameAr: 'بلد', nameEn: 'Land', currency: 'EGP', campaignsEnabled: true, taxRateBp: 1400, vatEnabled: true, feeRateBp: 250, giftFeeAmount: 500 });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ campaignsEnabled: true, taxRateBp: 1400, vatEnabled: true, feeRateBp: 250, giftFeeAmount: 500 });
    // Its own rate wins over the global one, which is the point of the two fields being separate.
    expect(res.body.effectiveFeeRateBp).toBe(250);
    expect(res.body.feeRateSource).toBe('country');
  });

  it('refuses a second row with the same code instead of overwriting the first', async () => {
    const code = await freeCode();
    const first = await create({ code, nameAr: 'الأول', nameEn: 'First', currency: 'EGP' });
    expect(first.status).toBe(201);
    const second = await create({ code, nameAr: 'التاني', nameEn: 'Second', currency: 'EGP' });
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('COUNTRY_EXISTS');
    const [row] = await ctx.db.select().from(schema.countries).where(eq(schema.countries.code, code));
    expect(row.nameEn).toBe('First');
  });

  it('refuses a lower-case code rather than storing two keys for one country', async () => {
    const res = await create({ code: 'zz', nameAr: 'بلد', nameEn: 'Land', currency: 'EGP' });
    expect(res.status).toBe(400);
    const rows = await ctx.db.select().from(schema.countries).where(eq(schema.countries.code, 'ZZ'));
    expect(rows).toHaveLength(0);
  });

  it('refuses a currency the platform does not price in', async () => {
    const code = await freeCode();
    const res = await create({ code, nameAr: 'بلد', nameEn: 'Land', currency: 'XYZ' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CURRENCY_NOT_PRICED');
    expect(res.body.currencies).toContain('EGP');
    const rows = await ctx.db.select().from(schema.countries).where(eq(schema.countries.code, code));
    expect(rows).toHaveLength(0);
  });
});
