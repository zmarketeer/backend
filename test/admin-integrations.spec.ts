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
const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 3);
  for (const key of S3_KEYS) saved[key] = process.env[key];
}, 120000);
afterAll(async () => {
  await ctx.close();
});
afterEach(() => {
  for (const key of S3_KEYS) {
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
      expect(Object.keys(row).sort()).toEqual(['configured', 'platform']);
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
