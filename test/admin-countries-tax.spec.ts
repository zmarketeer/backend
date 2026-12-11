import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';

/**
 * Tax is a per-country setting, edited from the countries panel, with no platform-wide default and no
 * guessed rate. The distinction this file exists to protect is null against zero: a country nobody has
 * set a rate for must answer null, because the console has to say "not set" in words, while zero is a
 * rate a country can genuinely choose.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 3);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('a country tax rate', () => {
  it('reads as null when nobody has set one, never as zero', async () => {
    const list = await request(ctx.http()).get('/v1/admin/countries').set(admin());
    expect(list.status).toBe(200);
    const eg = list.body.find((row: { code: string }) => row.code === 'EG');
    expect(eg).toHaveProperty('taxRateBp');
    expect(eg.taxRateBp).toBeNull();
  });

  it('sets a rate and returns it on the list and on the row', async () => {
    const patched = await request(ctx.http()).patch('/v1/admin/countries/EG').set(admin()).send({ taxRateBp: 1400 });
    expect(patched.status).toBe(200);
    expect(patched.body.taxRateBp).toBe(1400);

    const list = await request(ctx.http()).get('/v1/admin/countries').set(admin());
    const eg = list.body.find((row: { code: string }) => row.code === 'EG');
    expect(eg.taxRateBp).toBe(1400);
  });

  it('keeps two countries on different rates, so a rate is per country and not one number', async () => {
    const sa = await request(ctx.http()).patch('/v1/admin/countries/SA').set(admin()).send({ taxRateBp: 1500 });
    expect(sa.status).toBe(200);
    const list = await request(ctx.http()).get('/v1/admin/countries').set(admin());
    expect(list.body.find((row: { code: string }) => row.code === 'EG').taxRateBp).toBe(1400);
    expect(list.body.find((row: { code: string }) => row.code === 'SA').taxRateBp).toBe(1500);
  });

  it('takes zero as a rate and keeps it distinct from null', async () => {
    const zero = await request(ctx.http()).patch('/v1/admin/countries/SA').set(admin()).send({ taxRateBp: 0 });
    expect(zero.status).toBe(200);
    expect(zero.body.taxRateBp).toBe(0);
    const cleared = await request(ctx.http()).patch('/v1/admin/countries/SA').set(admin()).send({ taxRateBp: null });
    expect(cleared.body.taxRateBp).toBeNull();
  });

  it('refuses a rate that is not a percentage, and leaves the stored one alone', async () => {
    const tooBig = await request(ctx.http()).patch('/v1/admin/countries/EG').set(admin()).send({ taxRateBp: 10001 });
    expect(tooBig.status).toBe(400);
    const negative = await request(ctx.http()).patch('/v1/admin/countries/EG').set(admin()).send({ taxRateBp: -1 });
    expect(negative.status).toBe(400);
    const fraction = await request(ctx.http()).patch('/v1/admin/countries/EG').set(admin()).send({ taxRateBp: 14.5 });
    expect(fraction.status).toBe(400);

    const list = await request(ctx.http()).get('/v1/admin/countries').set(admin());
    expect(list.body.find((row: { code: string }) => row.code === 'EG').taxRateBp).toBe(1400);
  });

  it('is closed to a brand session, which is not the console', async () => {
    const asBrand = await request(ctx.http()).patch('/v1/admin/countries/EG').set(headers(seed.ownerToken, seed.brandId)).send({ taxRateBp: 500 });
    expect(asBrand.status).toBe(403);
  });
});
