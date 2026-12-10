import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * A stored object belongs to the brand whose id is in its key, and the download endpoint is the only
 * place a caller can name an object. Without the check it was a signed-URL dispenser for any key
 * anybody could name, and keys are not secret: one travels in every coverage row and payment receipt
 * the API returns.
 */

let ctx: TestCtx;
let ownerToken: string;
let glowOwnerToken: string;
let brandId: string;
let glowBrandId: string;

const as = (token: string, brand: string) => ({ Authorization: `Bearer ${token}`, 'X-Brand-Id': brand });

const presign = (token: string, brand: string) =>
  request(ctx.http())
    .post('/v1/brand/uploads/presign')
    .set(as(token, brand))
    .send({ fileName: 'proof.png', contentType: 'image/png' });

const download = (token: string, brand: string, key: string) =>
  request(ctx.http()).get('/v1/brand/uploads/download').query({ key }).set(as(token, brand));

beforeAll(async () => {
  ctx = await createTestApp();
  const s = await seededContext(ctx);
  ownerToken = s.ownerToken;
  glowOwnerToken = s.glowOwnerToken;
  brandId = s.brandId;
  glowBrandId = s.mixedCurrencyBrandId;
}, 60000);

afterAll(async () => {
  await ctx.close();
});

describe('the download endpoint', () => {
  it('hands a brand back its own object', async () => {
    const uploaded = await presign(ownerToken, brandId);
    expect(uploaded.status).toBe(201);
    expect(uploaded.body.key.startsWith(`brands/${brandId}/`)).toBe(true);

    const own = await download(ownerToken, brandId, uploaded.body.key);
    expect(own.status).toBe(200);
    expect(own.body.url).toBeTruthy();
  });

  it('refuses a key that belongs to another brand', async () => {
    const uploaded = await presign(ownerToken, brandId);
    const foreign = await download(glowOwnerToken, glowBrandId, uploaded.body.key);
    // Not found rather than forbidden: a key somebody may not use must not be confirmed to exist.
    expect(foreign.status).toBe(404);

    const other = await download(ownerToken, brandId, `brands/${glowBrandId}/coverage/1-proof.png`);
    expect(other.status).toBe(404);
  });

  it('refuses a key that names no brand at all', async () => {
    for (const key of ['receipts/1-proof.pdf', 'brands/not-a-uuid/coverage/1.png', 'brands/', '']) {
      const res = await download(ownerToken, brandId, key);
      expect(res.status, `key: ${key}`).toBe(404);
    }
  });
});
