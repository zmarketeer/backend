import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSeededTestApp, type TestCtx } from './helpers.js';

/**
 * The platform's own transfer destination is either empty or a whole, valid one.
 *
 * Whatever is stored in `billing.bank` is what every brand's top-up panel tells them to transfer to, and the terms
 * route offers `BANK_TRANSFER` the moment the IBAN field has anything in it. Before this, the setting's schema took
 * three free strings, so a typo or a half-filled block became a destination on a live payment screen and nothing
 * downstream would notice. Empty stays allowed - it is the state that means "not available yet" - and the in-between
 * is refused.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof createSeededTestApp>>['seed'];

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });
// A real-shaped Egyptian IBAN, the one the wallet specs use; the check digits are what the guard reads.
const IBAN = 'EG380019000500000000263180002';
const billing = (bank: { bankName: string; accountName: string; iban: string }, instapay = '') => ({
  feeRateBp: 1000,
  bank,
  instapay,
  wallets: [],
});
const save = (body: unknown) => request(ctx.http()).put('/v1/admin/settings/billing').set(admin()).send(body as object);

beforeAll(async () => {
  ({ ctx, seed } = await createSeededTestApp());
}, 240_000);
afterAll(async () => {
  await ctx.close();
});

describe('the billing destination', () => {
  it('accepts an empty destination, because that is "not available yet"', async () => {
    const res = await save(billing({ bankName: '', accountName: '', iban: '' }));
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
  });

  it('accepts a whole, valid destination', async () => {
    const res = await save(billing({ bankName: 'CIB', accountName: 'ZMarketeer', iban: IBAN }));
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    expect(res.body.value.bank.iban).toBe(IBAN);
  });

  it('refuses an IBAN with a wrong check digit, naming the field', async () => {
    const res = await save(billing({ bankName: 'CIB', accountName: 'ZMarketeer', iban: 'EG380019000500000000263180003' }));
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('bank');
  });

  it('refuses a half-filled destination, because a brand would read an account with no owner', async () => {
    const res = await save(billing({ bankName: 'CIB', accountName: '', iban: IBAN }));
    expect(res.status).toBe(400);
  });

  it('refuses an InstaPay handle that is not one', async () => {
    const res = await save(billing({ bankName: '', accountName: '', iban: '' }, 'zmarketeer'));
    expect(res.status).toBe(400);
  });

  it('leaves the stored destination alone when it refuses', async () => {
    const stored = await request(ctx.http()).get('/v1/admin/settings').set(admin());
    expect(stored.status, String(stored.text).slice(0, 300)).toBe(200);
    const value = (stored.body.settings ?? stored.body).billing ?? (stored.body.items ?? []).find((row: { key: string }) => row.key === 'billing')?.value;
    // The last accepted write was the valid one: a refusal is not a half-write.
    expect(value.bank.iban).toBe(IBAN);
  });
});
