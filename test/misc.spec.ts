import request from 'supertest';
import { and, eq, sql } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { syncProfiles } from '../src/worker/handlers.js';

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

describe('profile sync worker', () => {
  it('reads a due account, writes what the platform said, and never invents a number', async () => {
    const [account] = await ctx.db.select().from(schema.influencerAccounts).limit(1);
    // Everything is due: the seed's snapshots are older than the fifteen-day cadence at a date this test owns.
    const now = new Date(Date.now() + 40 * 86_400_000);
    const reads: string[] = [];
    const summary = await syncProfiles(
      ctx.db,
      async (platform, handle) => {
        reads.push(`${platform}:${handle}`);
        return { ok: true, servedBy: 'fake', attempts: [], value: { platform, handle, displayName: null, bio: null, avatarUrl: 'https://example.com/a.png', followers: 12_345, following: null, posts: null, verified: null, averageViews: 4_321, fetchedAt: now } };
      },
      now,
    );
    expect(summary.written).toBeGreaterThan(0);
    expect(summary.failed).toEqual([]);
    expect(reads.length).toBe(summary.read);

    const [after] = await ctx.db.select().from(schema.influencerAccounts).where(eq(schema.influencerAccounts.id, account.id));
    expect(after.followers).toBe(12_345);
    expect(after.avatarUrl).toBe('https://example.com/a.png');
    // The reading is stored as the day's snapshot, which is where the chart and the average views come from.
    const [snapshot] = await ctx.db
      .select()
      .from(schema.metricSnapshots)
      .where(and(eq(schema.metricSnapshots.accountId, account.id), eq(schema.metricSnapshots.day, summary.day)));
    expect(snapshot.followers).toBe(12_345);
    expect(snapshot.avgViews).toBe(4_321);

    // A second run on the same day finds the account read and leaves it alone: the cadence holds it.
    const again = await syncProfiles(ctx.db, async () => {
      throw new Error('a fresh account was read again');
    }, now);
    expect(again.read).toBe(0);
    expect(again.skipped).toBeGreaterThan(0);
  });

  it('writes nothing when the provider refuses, so a failure is not a reading', async () => {
    const [account] = await ctx.db.select().from(schema.influencerAccounts).limit(1);
    const now = new Date(Date.now() + 80 * 86_400_000);
    const summary = await syncProfiles(
      ctx.db,
      async (platform) => ({ ok: false, attempts: [{ strategy: 'fake', platform, refusal: { type: 'TRANSIENT', reason: 'upstream 503' } }], refusal: { type: 'TRANSIENT', reason: 'upstream 503' } }),
      now,
    );
    expect(summary.written).toBe(0);
    expect(summary.failed.length).toBe(summary.read);
    const rows = await ctx.db
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.metricSnapshots)
      .where(and(eq(schema.metricSnapshots.accountId, account.id), eq(schema.metricSnapshots.day, summary.day)));
    expect(rows[0].count).toBe(0);
  });

  it('names a platform with no provider instead of counting it as a failure', async () => {
    const now = new Date(Date.now() + 120 * 86_400_000);
    const summary = await syncProfiles(
      ctx.db,
      async (platform) => ({ ok: false, attempts: [], refusal: { type: 'UNSUPPORTED', reason: `No provider serves PROFILE for ${platform} in this deployment` } }),
      now,
    );
    expect(summary.failed).toEqual([]);
    expect(summary.unconfigured.length).toBeGreaterThan(0);
    expect(summary.written).toBe(0);
  });
});
