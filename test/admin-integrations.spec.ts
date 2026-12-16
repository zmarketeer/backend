import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';

/**
 * The console's integrations panel asks one question per platform: is this deployment configured for it?
 * The answer is a boolean and nothing else. No value travels, masked or otherwise, because a masked key
 * still leaves the deploy it was kept in, and the whole point of keeping credentials in the environment
 * is that they stay there.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

const S3_KEYS = ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY', 'S3_SECRET_KEY'] as const;
const VAPID_KEYS = ['PUSH_VAPID_PUBLIC_KEY', 'PUSH_VAPID_PRIVATE_KEY'] as const;
const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 3);
  for (const key of [...S3_KEYS, ...VAPID_KEYS]) saved[key] = process.env[key];
}, 120000);
afterAll(async () => {
  await ctx.close();
});
afterEach(() => {
  for (const key of [...S3_KEYS, ...VAPID_KEYS]) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe('the integrations panel read', () => {
  it('answers one row per integration with a platform and a boolean, and nothing else', async () => {
    const res = await request(ctx.http()).get('/v1/admin/integrations').set(admin());
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.items)).toBe(true);
    expect(res.body.items.map((row: { platform: string }) => row.platform)).toEqual([
      'STORAGE',
      'REALTIME',
      'PUSH',
      'MAIL',
      'YOUTUBE',
    ]);
    for (const row of res.body.items) {
      // The PUSH row carries one extra boolean, and only it: the browser path fails independently of the
      // phone path, so one answer cannot stand for both. Nothing else may grow a field, and no value
      // ever travels - these are booleans about the deployment, not the keys themselves.
      const keys = row.platform === 'PUSH' ? ['configured', 'platform', 'webPushConfigured'] : ['configured', 'platform'];
      expect(Object.keys(row).sort()).toEqual(keys);
      expect(typeof row.configured).toBe('boolean');
    }
  });

  it('reads a fully configured integration as configured, and never sends its value', async () => {
    process.env.S3_ENDPOINT = 'https://sentinel-endpoint.example';
    process.env.S3_BUCKET = 'sentinel-bucket-name';
    process.env.S3_ACCESS_KEY = 'sentinel-access-key';
    process.env.S3_SECRET_KEY = 'sentinel-secret-key';

    const res = await request(ctx.http()).get('/v1/admin/integrations').set(admin());
    expect(res.status).toBe(200);
    expect(res.body.items.find((row: { platform: string }) => row.platform === 'STORAGE').configured).toBe(true);

    // Nothing about the credentials is in the body, not even a masked form of them.
    const body = JSON.stringify(res.body);
    for (const value of ['sentinel-endpoint.example', 'sentinel-bucket-name', 'sentinel-access-key', 'sentinel-secret-key']) {
      expect(body).not.toContain(value);
    }
  });

  it('reads a half-configured integration as not configured', async () => {
    process.env.S3_ENDPOINT = 'https://sentinel-endpoint.example';
    process.env.S3_BUCKET = 'sentinel-bucket-name';
    delete process.env.S3_ACCESS_KEY;
    delete process.env.S3_SECRET_KEY;

    const res = await request(ctx.http()).get('/v1/admin/integrations').set(admin());
    expect(res.body.items.find((row: { platform: string }) => row.platform === 'STORAGE').configured).toBe(false);
  });

  it('is closed to a brand session, which is not the console', async () => {
    const asBrand = await request(ctx.http()).get('/v1/admin/integrations').set(headers(seed.ownerToken, seed.brandId));
    expect(asBrand.status).toBe(403);
  });
});

describe('the browser push path answers for itself', () => {
  const pushRow = async () => {
    const res = await request(ctx.http()).get('/v1/admin/integrations').set(admin());
    expect(res.status).toBe(200);
    return (res.body.items as { platform: string; configured: boolean; webPushConfigured?: boolean }[]).find((row) => row.platform === 'PUSH')!;
  };

  it('is false when the VAPID pair is absent, without pretending the phone path is the answer', async () => {
    for (const key of VAPID_KEYS) delete process.env[key];
    const row = await pushRow();
    expect(row.webPushConfigured).toBe(false);
  });

  it('is true when both halves of the pair are in the process', async () => {
    process.env.PUSH_VAPID_PUBLIC_KEY = 'test-public-key';
    process.env.PUSH_VAPID_PRIVATE_KEY = 'test-private-key';
    expect((await pushRow()).webPushConfigured).toBe(true);
  });

  it('is false when only one half is there, because half a pair cannot sign anything', async () => {
    process.env.PUSH_VAPID_PUBLIC_KEY = 'test-public-key';
    delete process.env.PUSH_VAPID_PRIVATE_KEY;
    expect((await pushRow()).webPushConfigured).toBe(false);
  });

  it('does not move the phone answer either way', async () => {
    // FCM is absent in the test environment, so `configured` is false; setting the VAPID pair must not
    // turn the phone path green by association.
    const before = await pushRow();
    process.env.PUSH_VAPID_PUBLIC_KEY = 'test-public-key';
    process.env.PUSH_VAPID_PRIVATE_KEY = 'test-private-key';
    const after = await pushRow();
    expect(after.configured).toBe(before.configured);
  });
});
