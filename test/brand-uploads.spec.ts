import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localPath } from '../src/modules/storage/local-storage.js';
import { UPLOAD_MAX_BYTES } from '../src/modules/storage/storage.service.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * The upload the browser uses: the file is posted to the API and the API writes it.
 *
 * The filesystem driver stands in for the bucket, so the bytes are proved to have been written
 * rather than merely signed for. The bucket path is covered too, with `fetch` stubbed, because what
 * matters there is that the server makes the PUT itself and the credential never leaves the process.
 */
const mediaRoot = await mkdtemp(join(tmpdir(), 'brand-uploads-'));
const s3Env = {
  S3_ENDPOINT: process.env.S3_ENDPOINT,
  S3_BUCKET: process.env.S3_BUCKET,
  S3_ACCESS_KEY: process.env.S3_ACCESS_KEY,
  S3_SECRET_KEY: process.env.S3_SECRET_KEY,
  S3_PUBLIC_BASE_URL: process.env.S3_PUBLIC_BASE_URL,
};
delete process.env.S3_ENDPOINT;
delete process.env.S3_BUCKET;
delete process.env.S3_ACCESS_KEY;
delete process.env.S3_SECRET_KEY;
delete process.env.S3_PUBLIC_BASE_URL;
process.env.STORAGE_LOCAL_DIR = mediaRoot;

let ctx: TestCtx;
let ownerToken: string;
let influencerToken: string;
let brandId: string;
let glowBrandId: string;

const asBrand = (token = ownerToken, brand = brandId) => ({ Authorization: `Bearer ${token}`, 'X-Brand-Id': brand });
const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a5c40000000049454e44ae426082',
  'hex',
);

function upload(token: string, brand: string, body: Buffer, filename = 'receipt.png', contentType = 'image/png') {
  return request(ctx.http()).post('/v1/brand/uploads/object').set(asBrand(token, brand)).attach('file', body, { filename, contentType });
}

beforeAll(async () => {
  ctx = await createTestApp();
  const s = await seededContext(ctx);
  ownerToken = s.ownerToken;
  influencerToken = s.influencerToken;
  brandId = s.brandId;
  glowBrandId = s.mixedCurrencyBrandId;
}, 60000);

afterAll(async () => {
  for (const [k, v] of Object.entries(s3Env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  delete process.env.STORAGE_LOCAL_DIR;
});

describe('POST /v1/brand/uploads/object', () => {
  it('writes the bytes it was sent and returns the key it minted', async () => {
    const res = await upload(ownerToken, brandId, PNG);
    expect(res.status).toBe(201);
    expect(res.body.bytes).toBe(PNG.length);
    // The key shape is the one every coverage row already carries, so nothing downstream changes.
    expect(res.body.key.startsWith(`brands/${brandId}/coverage/`)).toBe(true);
    expect(res.body.key.endsWith('receipt.png')).toBe(true);
    const written = await readFile(localPath(res.body.key));
    expect(written.equals(PNG)).toBe(true);
  });

  it('refuses a type outside the allowed list', async () => {
    const res = await upload(ownerToken, brandId, Buffer.from('<svg/>'), 'x.svg', 'image/svg+xml');
    expect(res.status).toBe(400);
    expect(String(res.body.message)).toContain('Unsupported content type');
  });

  it('refuses an empty file', async () => {
    const res = await upload(ownerToken, brandId, Buffer.alloc(0));
    expect(res.status).toBe(400);
  });

  it('refuses a file over the ceiling', async () => {
    const res = await upload(ownerToken, brandId, Buffer.alloc(UPLOAD_MAX_BYTES + 1));
    expect(res.status).toBe(413);
  });

  it('refuses a caller with no brand role', async () => {
    const res = await upload(influencerToken, brandId, PNG);
    expect(res.status).toBe(403);
  });

  it('makes the PUT itself when a bucket is configured', async () => {
    process.env.S3_ENDPOINT = 'https://s3.example.test';
    process.env.S3_BUCKET = 'zmarketeer-media';
    process.env.S3_ACCESS_KEY = 'AKIAEXAMPLE';
    process.env.S3_SECRET_KEY = 'secretexample';
    const calls: { url: string; method?: string; body?: Uint8Array }[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => {
      calls.push({ url: String(url), method: init?.method, body: init?.body });
      return { ok: true, status: 200 } as any;
    }) as any;
    try {
      const res = await upload(ownerToken, brandId, PNG, 'proof.png');
      expect(res.status).toBe(201);
      expect(calls).toHaveLength(1);
      expect(calls[0].method).toBe('PUT');
      expect(calls[0].url.startsWith('https://s3.example.test/zmarketeer-media/brands/')).toBe(true);
      expect(calls[0].url).toContain('/coverage/');
      expect(Buffer.from(calls[0].body!).equals(PNG)).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
      delete process.env.S3_ENDPOINT;
      delete process.env.S3_BUCKET;
      delete process.env.S3_ACCESS_KEY;
      delete process.env.S3_SECRET_KEY;
    }
  });

  it('reports a refused write instead of returning a key for it', async () => {
    process.env.S3_ENDPOINT = 'https://s3.example.test';
    process.env.S3_BUCKET = 'zmarketeer-media';
    process.env.S3_ACCESS_KEY = 'AKIAEXAMPLE';
    process.env.S3_SECRET_KEY = 'secretexample';
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: false, status: 403 }) as any) as any;
    try {
      const res = await upload(ownerToken, brandId, PNG);
      expect(res.status).toBe(400);
      expect(String(res.body.message)).toContain('403');
    } finally {
      globalThis.fetch = realFetch;
      delete process.env.S3_ENDPOINT;
      delete process.env.S3_BUCKET;
      delete process.env.S3_ACCESS_KEY;
      delete process.env.S3_SECRET_KEY;
    }
  });
});
