import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

// Keys are minted by the upload route, so the object store is the local filesystem driver: what this
// spec needs is a real key from a real upload, not a bucket.
const mediaRoot = await mkdtemp(join(tmpdir(), 'upload-authorization-'));
const s3Env = {
  S3_ENDPOINT: process.env.S3_ENDPOINT,
  S3_BUCKET: process.env.S3_BUCKET,
  S3_ACCESS_KEY: process.env.S3_ACCESS_KEY,
  S3_SECRET_KEY: process.env.S3_SECRET_KEY,
  S3_PUBLIC_BASE_URL: process.env.S3_PUBLIC_BASE_URL,
};
for (const key of Object.keys(s3Env)) delete process.env[key];
process.env.STORAGE_LOCAL_DIR = mediaRoot;

const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a5c40000000049454e44ae426082',
  'hex',
);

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

const upload = (token: string, brand: string) =>
  request(ctx.http())
    .post('/v1/brand/uploads/object')
    .set(as(token, brand))
    .attach('file', PNG, { filename: 'proof.png', contentType: 'image/png' });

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
  for (const [k, v] of Object.entries(s3Env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  delete process.env.STORAGE_LOCAL_DIR;
});

describe('the download endpoint', () => {
  it('hands a brand back its own object', async () => {
    const uploaded = await upload(ownerToken, brandId);
    expect(uploaded.status).toBe(201);
    expect(uploaded.body.key.startsWith(`brands/${brandId}/`)).toBe(true);

    const own = await download(ownerToken, brandId, uploaded.body.key);
    expect(own.status).toBe(200);
    expect(own.body.url).toBeTruthy();
  });

  it('refuses a key that belongs to another brand', async () => {
    const uploaded = await upload(ownerToken, brandId);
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
