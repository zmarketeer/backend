import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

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

/**
 * The platform fee and the VAT switch sit on the same country row. The fee has a fallback (the global
 * `billing.feeRateBp`) and VAT has a switch, and the console has to be able to tell "no rate of its own"
 * apart from "a rate of zero": the first falls back, the second would price the fee at nothing.
 */
describe('a country platform fee and VAT switch', () => {
  /** The billing row as it stands, so a case that blanks the global rate can put it back exactly. */
  let billingValue: Record<string, unknown> = {};
  beforeAll(async () => {
    const [row] = await ctx.db.select().from(schema.platformSettings).where(eq(schema.platformSettings.key, 'billing'));
    billingValue = (row?.value as Record<string, unknown>) ?? { feeRateBp: 1000, bank: { bankName: '', accountName: '', iban: '' } };
  });

  it('reads the fee as null and VAT as off before anyone sets them', async () => {
    const list = await request(ctx.http()).get('/v1/admin/countries').set(admin());
    const eg = list.body.find((row: { code: string }) => row.code === 'EG');
    expect(eg.feeRateBp).toBeNull();
    expect(eg.vatEnabled).toBe(false);
  });

  it('says which rate a blank fee falls back to, so a screen can print it beside the field', async () => {
    const list = await request(ctx.http()).get('/v1/admin/countries').set(admin());
    const eg = list.body.find((row: { code: string }) => row.code === 'EG');
    // Blank in the field, but the number that applies is the global one, and the row says so.
    expect(eg.feeRateBp).toBeNull();
    expect(eg.feeRateSource).toBe('global');
    expect(eg.effectiveFeeRateBp).toBe(1000);
    expect(eg.feeRateWarning).toBeNull();
  });

  it('warns instead of showing a blank when neither the country nor the global has a rate', async () => {
    // Nothing is charged and the total is unknown in that state, which is not the same as a fee of zero.
    await ctx.db.update(schema.platformSettings).set({ value: { ...billingValue, feeRateBp: null } }).where(eq(schema.platformSettings.key, 'billing'));
    try {
      const list = await request(ctx.http()).get('/v1/admin/countries').set(admin());
      const eg = list.body.find((row: { code: string }) => row.code === 'EG');
      expect(eg.feeRateSource).toBe('unset');
      expect(eg.effectiveFeeRateBp).toBeNull();
      expect(String(eg.feeRateWarning)).toContain('غير معروف');
    } finally {
      await ctx.db.update(schema.platformSettings).set({ value: billingValue }).where(eq(schema.platformSettings.key, 'billing'));
    }
  });

  it('sets a country fee and a VAT switch, and reads them back', async () => {
    const patched = await request(ctx.http()).patch('/v1/admin/countries/SA').set(admin()).send({ feeRateBp: 500, vatEnabled: true, taxRateBp: 1500 });
    expect(patched.status).toBe(200);
    expect(patched.body.feeRateBp).toBe(500);
    expect(patched.body.vatEnabled).toBe(true);

    const list = await request(ctx.http()).get('/v1/admin/countries').set(admin());
    const sa = list.body.find((row: { code: string }) => row.code === 'SA');
    expect(sa.feeRateBp).toBe(500);
    expect(sa.vatEnabled).toBe(true);
    // And the other country is untouched: a fee is per country, not one number for the platform.
    expect(list.body.find((row: { code: string }) => row.code === 'EG').feeRateBp).toBeNull();
  });

  it('turns VAT off while keeping the rate, so the rate is not lost when the switch flips', async () => {
    const off = await request(ctx.http()).patch('/v1/admin/countries/SA').set(admin()).send({ vatEnabled: false });
    expect(off.status).toBe(200);
    expect(off.body.vatEnabled).toBe(false);
    expect(off.body.taxRateBp).toBe(1500);
  });

  it('refuses a fee that is not a percentage', async () => {
    const tooBig = await request(ctx.http()).patch('/v1/admin/countries/EG').set(admin()).send({ feeRateBp: 10001 });
    expect(tooBig.status).toBe(400);
  });
});

describe('a country gift fee', () => {
  it('reads as null and sets per country, so a gift campaign is never free by accident', async () => {
    const before = await request(ctx.http()).get('/v1/admin/countries').set(admin());
    expect(before.body.find((row: { code: string }) => row.code === 'EG').giftFeeAmount).toBeNull();

    const patched = await request(ctx.http()).patch('/v1/admin/countries/EG').set(admin()).send({ giftFeeAmount: 25000 });
    expect(patched.status).toBe(200);
    expect(patched.body.giftFeeAmount).toBe(25000);

    const list = await request(ctx.http()).get('/v1/admin/countries').set(admin());
    expect(list.body.find((row: { code: string }) => row.code === 'EG').giftFeeAmount).toBe(25000);
    // Per country, not one platform number.
    expect(list.body.find((row: { code: string }) => row.code === 'SA').giftFeeAmount).toBeNull();
  });
});
