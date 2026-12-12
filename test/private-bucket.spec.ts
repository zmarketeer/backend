import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StorageService } from '../src/modules/storage/storage.service.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * Two buckets: private data in one, anything the public is meant to see in the other.
 *
 * The split is a property of the bucket, not of a route: a bucket is public or it is not, so a
 * receipt sitting in the bucket that serves brand logos is public at its path no matter what the API
 * returns. These cases pin the routing, the fallback that keeps an old key readable, and the fact
 * that an unset variable leaves everything exactly as it was.
 */
const KEYS = ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY', 'S3_SECRET_KEY', 'S3_PRIVATE_DATA_BUCKET'] as const;
const saved: Record<string, string | undefined> = {};
for (const key of KEYS) saved[key] = process.env[key];

const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a5c40000000049454e44ae426082',
  'hex',
);

let ctx: TestCtx;
let storage: StorageService;
let brandId: string;

const bucketEnv = (privateBucket: string | undefined) => {
  process.env.S3_ENDPOINT = 'https://s3.example.test';
  process.env.S3_BUCKET = 'zmarketeer-media';
  process.env.S3_ACCESS_KEY = 'AKIAEXAMPLE';
  process.env.S3_SECRET_KEY = 'secretexample';
  if (privateBucket === undefined) delete process.env.S3_PRIVATE_DATA_BUCKET;
  else process.env.S3_PRIVATE_DATA_BUCKET = privateBucket;
};

/** Runs a body with fetch captured, so the signed URL the API produced can be read. */
async function withFetch<T>(answer: (url: string, method?: string) => { ok: boolean; headers?: Record<string, string> }, body: () => Promise<T>) {
  const calls: { url: string; method?: string }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    const method = init?.method ?? 'GET';
    calls.push({ url: String(url), method });
    const a = answer(String(url), method);
    return { ok: a.ok, status: a.ok ? 200 : 404, headers: { get: (n: string) => (a.headers ?? {})[n.toLowerCase()] ?? null } } as any;
  }) as any;
  try {
    const value = await body();
    return { value, calls };
  } finally {
    globalThis.fetch = real;
  }
}

beforeAll(async () => {
  ctx = await createTestApp();
  const s = await seededContext(ctx);
  brandId = s.brandId;
  storage = ctx.app.get(StorageService);
}, 60000);

afterAll(async () => {
  await ctx.close();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('with no private bucket configured', () => {
  it('writes to the one bucket, exactly as before the setting existed', async () => {
    bucketEnv(undefined);
    const { value, calls } = await withFetch(() => ({ ok: true }), () =>
      storage.putForBrand(brandId, { fileName: 'receipt.png', contentType: 'image/png', bytes: PNG }),
    );
    expect(value.key.startsWith(`brands/${brandId}/coverage/`)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('PUT');
    expect(calls[0].url.startsWith('https://s3.example.test/zmarketeer-media/brands/')).toBe(true);
  });
});

describe('with a private bucket configured', () => {
  it('writes a receipt to the private bucket, not the shared one', async () => {
    bucketEnv('zmarketeer-private');
    const { value, calls } = await withFetch(() => ({ ok: true }), () =>
      storage.putForBrand(brandId, { fileName: 'receipt.png', contentType: 'image/png', bytes: PNG }),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].url.startsWith('https://s3.example.test/zmarketeer-private/brands/')).toBe(true);
    expect(calls[0].url).not.toContain('zmarketeer-media');
    expect(value.url).toBeNull();
  });

  it('signs a read against the private bucket when the object is there', async () => {
    bucketEnv('zmarketeer-private');
    const key = `brands/${brandId}/coverage/1-proof.png`;
    const { value, calls } = await withFetch((url) => ({ ok: url.includes('zmarketeer-private'), headers: { 'content-length': '12' } }), () =>
      storage.download(key),
    );
    expect(calls[0].method).toBe('HEAD');
    expect(value.url).toContain('/zmarketeer-private/');
    expect(value.public).toBe(false);
    expect(value.expiresAt).toBeGreaterThan(Date.now());
  });

  it('falls back to the shared bucket for a key written before the split', async () => {
    bucketEnv('zmarketeer-private');
    const key = `brands/${brandId}/coverage/old-receipt.png`;
    const { value, calls } = await withFetch((url) => ({ ok: !url.includes('zmarketeer-private'), headers: { 'content-length': '12' } }), () =>
      storage.download(key),
    );
    // The private bucket was asked first and answered nothing, so the old bucket signs it.
    expect(calls[0].url).toContain('zmarketeer-private');
    expect(value.url).toContain('/zmarketeer-media/');
    expect(value.public).toBe(false);
  });

  it('puts a chat attachment in the private bucket too', async () => {
    bucketEnv('zmarketeer-private');
    const conversationId = '22ef5e41-42a6-4472-952d-42ba52c3661d';
    // The client makes the PUT, so what this asserts is the bucket the ticket points at.
    const ticket = await storage.uploadForConversation(conversationId, { fileName: 'photo.png', contentType: 'image/png', byteSize: PNG.length });
    expect(ticket.url.startsWith(`https://s3.example.test/zmarketeer-private/conversations/${conversationId}/`)).toBe(true);
    expect(ticket.url).not.toContain('zmarketeer-media');
  });

  it('reads a chat attachment back from the private bucket', async () => {
    bucketEnv('zmarketeer-private');
    const conversationId = '22ef5e41-42a6-4472-952d-42ba52c3661d';
    const key = `conversations/${conversationId}/1-photo.png`;
    const { value } = await withFetch((url) => ({ ok: url.includes('zmarketeer-private'), headers: { 'content-length': '12' } }), () =>
      storage.downloadForConversation(conversationId, key),
    );
    expect(value.url).toContain('/zmarketeer-private/');
  });
});
