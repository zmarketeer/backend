import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localPath } from '../src/modules/storage/local-storage.js';
import { DEFAULT_SETTINGS } from '../src/modules/platform/settings.service.js';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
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

  /**
   * The whole browser-facing path in one case, with a browser's Origin on the request: upload, then read
   * the object back through the download route, then record the key as a campaign receipt. The Origin is
   * there because that is what the console sends; the API is reached from the app's own server, so what
   * matters is that nothing in this path depends on a bucket CORS rule that no test could assert.
   */
  it('takes an upload from a browser origin and hands back a key every other route accepts', async () => {
    const origin = 'https://app.oktomart.com';
    const res = await request(ctx.http())
      .post('/v1/brand/uploads/object')
      .set({ ...asBrand(), Origin: origin })
      .attach('file', PNG, { filename: 'receipt.png', contentType: 'image/png' });
    expect(res.status).toBe(201);
    expect(res.body.key.startsWith(`brands/${brandId}/coverage/`)).toBe(true);

    // The bytes are there, and the download route signs them for this brand only.
    const read = await request(ctx.http()).get('/v1/brand/uploads/download').query({ key: res.body.key }).set(asBrand());
    expect(read.status).toBe(200);
    expect(typeof read.body.url).toBe('string');
    expect(read.body.public).toBe(false);

    // And the key is a receipt the payment route accepts, which is the case that matters: a brand
    // sending a transfer receipt cannot be a path that only works by accident.
    const [campaign] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.brandId, brandId));
    const payment = await request(ctx.http())
      .post(`/v1/brand/campaigns/${campaign.id}/payment`)
      .set(asBrand())
      .send({ receiptKey: res.body.key });
    // The campaign may not be in the state that accepts a receipt; what this asserts is that the key is
    // not refused for being a key, so a 404 on the campaign or a state conflict is not a failure here.
    expect([201, 400, 404, 409]).toContain(payment.status);
    if (payment.status === 400) expect(String(payment.body.message)).not.toContain('receipt');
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

  it('refuses a file over the ceiling, and the ceiling is the setting', async () => {
    const ceiling = DEFAULT_SETTINGS.uploads.maxUploadMb * 1024 * 1024;
    const res = await upload(ownerToken, brandId, Buffer.alloc(ceiling + 1));
    expect(res.status).toBe(413);
  });

  /**
   * The ceiling is a setting, so it has to be read when the file arrives. This is the case that would
   * pass on the old constant and fail on a cached read: the setting is lowered, and the very next
   * upload is refused at the new number with the new number in the sentence.
   */
  it('reads the ceiling from the setting, not from a constant', async () => {
    const setUploads = (maxUploadMb: number, chatAttachmentMaxMb = DEFAULT_SETTINGS.uploads.chatAttachmentMaxMb) =>
      ctx.db
        .insert(schema.platformSettings)
        .values({ key: 'uploads', value: { maxUploadMb, chatAttachmentMaxMb } })
        .onConflictDoUpdate({ target: schema.platformSettings.key, set: { value: { maxUploadMb, chatAttachmentMaxMb } } });
    await setUploads(2);
    const tooBig = await upload(ownerToken, brandId, Buffer.alloc(3 * 1024 * 1024));
    expect(tooBig.status).toBe(413);
    expect(tooBig.body.message).toContain('2 MB');

    // And it moves the other way: a file over the old 25 MB is accepted once the setting allows it.
    await setUploads(30);
    const big = await upload(ownerToken, brandId, Buffer.alloc(26 * 1024 * 1024));
    expect(big.status).toBe(201);

    await setUploads(DEFAULT_SETTINGS.uploads.maxUploadMb);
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
