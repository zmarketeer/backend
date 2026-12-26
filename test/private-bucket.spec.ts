import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StorageService } from '../src/modules/storage/storage.service.js';
import type { SettingsService } from '../src/modules/platform/settings.service.js';

/**
 * Two buckets: private data in one, anything the public is meant to see in the other.
 *
 * The split is a property of the bucket, not of a route: a bucket is public or it is not, so a
 * receipt sitting in the bucket that serves brand logos is public at its path no matter what the API
 * returns. These cases pin the routing, the fallback that keeps an old key readable, and the fact
 * that an unset variable leaves everything exactly as it was.
 */
const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a5c40000000049454e44ae426082',
  'hex',
);

const brandId = '10000000-0000-4000-8000-000000000001';
const settings = {
  async get(key: string) {
    if (key === 'uploads') return { maxUploadMb: 25, chatAttachmentMaxMb: 50 };
    if (key === 'storage') return { downloadLinkSeconds: 300, uploadTicketSeconds: 900 };
    throw new Error(`Unexpected storage setting: ${key}`);
  },
};
const storage = new StorageService(settings as unknown as SettingsService);

beforeEach(() => {
  vi.stubEnv('DATABASE_URL', 'postgres://unused');
  vi.stubEnv('JWT_SECRET', 'test-jwt-secret-not-for-production');
  vi.stubEnv('WHATSAPP_CREDENTIAL_KEY', 'test-whatsapp-key-not-for-production');
  vi.stubEnv('S3_ENDPOINT', 'https://s3.example.test');
  vi.stubEnv('S3_BUCKET', 'zmarketeer-media');
  vi.stubEnv('S3_ACCESS_KEY', 'AKIAEXAMPLE');
  vi.stubEnv('S3_SECRET_KEY', 'secretexample');
  vi.stubEnv('S3_FORCE_PATH_STYLE', 'true');
});

const bucketEnv = (privateBucket: string | undefined) => vi.stubEnv('S3_PRIVATE_DATA_BUCKET', privateBucket);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** Runs a body with the network boundary stubbed and records the requests the service makes. */
async function withFetch<T>(answer: (url: string, method: string) => { ok: boolean; headers?: Record<string, string> }, body: () => Promise<T>) {
  const calls: { url: string; method: string }[] = [];
  vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({ url: String(url), method });
    const result = answer(String(url), method);
    return new Response(null, { status: result.ok ? 200 : 404, headers: result.headers });
  });
  return { value: await body(), calls };
}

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
