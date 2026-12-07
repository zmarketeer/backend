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
  it('presigns an allowed media type', async () => {
    const res = await request(ctx.http())
      .post('/v1/brand/uploads/presign')
      .set(headers(seed.ownerToken, seed.brandId))
      .send({ fileName: 'story cover.jpg', contentType: 'image/jpeg' });
    expect(res.status).toBe(201);
    expect(res.body.url).toContain('X-Amz-Signature=');
    expect(res.body.key).toContain(`brands/${seed.brandId}/coverage/`);
  });

  it('serves a signed read while the bucket is private, and a public url once a host is set', async () => {
    const key = `brands/${seed.brandId}/coverage/proof.jpg`;
    const signed = await request(ctx.http())
      .get('/v1/brand/uploads/download')
      .query({ key })
      .set(headers(seed.ownerToken, seed.brandId));
    expect(signed.status).toBe(200);
    expect(signed.body.url).toContain('X-Amz-Signature=');
    expect(signed.body.public).toBe(false);

    const previous = process.env.S3_PUBLIC_BASE_URL;
    process.env.S3_PUBLIC_BASE_URL = 'https://cdn.example.com';
    try {
      const open = await request(ctx.http())
        .get('/v1/brand/uploads/download')
        .query({ key })
        .set(headers(seed.ownerToken, seed.brandId));
      expect(open.status).toBe(200);
      expect(open.body.url).toBe(`https://cdn.example.com/${key}`);
      expect(open.body.public).toBe(true);
      expect(open.body.expiresAt).toBeNull();
    } finally {
      if (previous === undefined) delete process.env.S3_PUBLIC_BASE_URL;
      else process.env.S3_PUBLIC_BASE_URL = previous;
    }
  });

  it('refuses an unsupported type', async () => {
    const res = await request(ctx.http())
      .post('/v1/brand/uploads/presign')
      .set(headers(seed.ownerToken, seed.brandId))
      .send({ fileName: 'script.sh', contentType: 'application/x-sh' });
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
