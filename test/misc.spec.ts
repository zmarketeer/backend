import request from 'supertest';
import { eq, sql } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { runMetricsSnapshot } from '../src/worker/handlers.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 12);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('health and public data', () => {
  it('answers health without auth', async () => {
    const res = await request(ctx.http()).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });

  it('lists only enabled countries publicly', async () => {
    const res = await request(ctx.http()).get('/v1/public/countries');
    expect(res.status).toBe(200);
    expect(res.body.map((c: any) => c.code).sort()).toEqual(['EG', 'SA']);
  });
});

describe('coverage uploads', () => {
  it('no longer serves the presigned route the browser used to need', async () => {
    // Removed with the browser-facing path: the file is posted to the API now. A route left behind
    // would be found by a future change and used again, so its absence is asserted.
    const res = await request(ctx.http())
      .post('/v1/brand/uploads/presign')
      .set(headers(seed.ownerToken, seed.brandId))
      .send({ fileName: 'story cover.jpg', contentType: 'image/jpeg' });
    expect(res.status).toBe(404);
  });

  it('signs every read, and stays signed even when a public host is configured', async () => {
    const key = `brands/${seed.brandId}/coverage/proof.jpg`;
    const signed = await request(ctx.http())
      .get('/v1/brand/uploads/download')
      .query({ key })
      .set(headers(seed.ownerToken, seed.brandId));
    expect(signed.status).toBe(200);
    expect(signed.body.url).toContain('X-Amz-Signature=');
    expect(signed.body.public).toBe(false);
    const ttl = signed.body.expiresAt - Date.now();
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(300_000);

    // A public host used to turn this into a bare, permanent path to a brand's payment proof. It is
    // not a supported way to read an upload any more, so setting one changes nothing.
    const previous = process.env.S3_PUBLIC_BASE_URL;
    process.env.S3_PUBLIC_BASE_URL = 'https://assets.example.com';
    try {
      const withHost = await request(ctx.http())
        .get('/v1/brand/uploads/download')
        .query({ key })
        .set(headers(seed.ownerToken, seed.brandId));
      expect(withHost.status).toBe(200);
      expect(withHost.body.url).toContain('X-Amz-Signature=');
      expect(withHost.body.url).not.toContain('assets.example.com');
      expect(withHost.body.public).toBe(false);
      expect(withHost.body.expiresAt).toBeTruthy();
    } finally {
      if (previous === undefined) delete process.env.S3_PUBLIC_BASE_URL;
      else process.env.S3_PUBLIC_BASE_URL = previous;
    }
  });

  it('refuses an unsupported type', async () => {
    const res = await request(ctx.http())
      .post('/v1/brand/uploads/object')
      .set(headers(seed.ownerToken, seed.brandId))
      .attach('file', Buffer.from('#!/bin/sh\necho hi\n'), { filename: 'script.sh', contentType: 'application/x-sh' });
    expect(res.status).toBe(400);
  });
});

describe('metrics snapshot worker', () => {
  it('writes a missing day once and is idempotent on a second run', async () => {
    // The seed already covers today, so a run for today has nothing to do.
    const today = await runMetricsSnapshot(ctx.db);
    expect(today.written).toBe(0);

    const tomorrow = new Date(Date.now() + 86_400_000);
    const first = await runMetricsSnapshot(ctx.db, tomorrow);
    expect(first.written).toBeGreaterThan(0);
    const second = await runMetricsSnapshot(ctx.db, tomorrow);
    expect(second.written).toBe(0);

    const accounts = await ctx.db.select({ count: sql<number>`count(*)::int` }).from(schema.influencerAccounts);
    const [row] = await ctx.db
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.metricSnapshots)
      .where(eq(schema.metricSnapshots.day, first.day));
    expect(row.count).toBe(accounts[0].count);
  });
});
