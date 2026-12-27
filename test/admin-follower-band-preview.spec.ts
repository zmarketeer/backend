import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createSeededTestApp, type TestCtx } from './helpers.js';

/**
 * The tier screen has to say how many profiles a threshold change moves before anyone saves it.
 *
 * `followerBandBoundaryMoves` is already computed beside the stored bands, so the number exists - but only for the
 * bands on disk. A person who types 15,000 into a boundary field needs the count for 15,000, and a screen that can
 * only show the stored number makes them save first and find out after.
 *
 * The preview takes the same shape the setting stores and answers the same list, without writing. It is a sibling
 * route rather than a `dryRun` flag on the PUT: a flag on a write route is one typo away from a write.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof createSeededTestApp>>['seed'];

beforeAll(async () => {
  ({ ctx, seed } = await createSeededTestApp());
}, 240_000);
afterAll(async () => {
  await ctx.close();
});

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });
type Moves = { followerBandBoundaryMoves: { platform: string; threshold: number; profiles: number }[] };

const bands = (nanoMax: number) => ({
  INSTAGRAM: [
    { name: 'NANO', labelAr: 'نانو', minFollowers: 1000, maxFollowers: nanoMax, sortOrder: 0 },
    { name: 'MICRO', labelAr: 'مايكرو', minFollowers: nanoMax, maxFollowers: 100000, sortOrder: 1 },
    { name: 'MACRO', labelAr: 'ماكرو', minFollowers: 100000, maxFollowers: 500000, sortOrder: 2 },
    { name: 'MEGA', labelAr: 'ميجا', minFollowers: 500000, maxFollowers: null, sortOrder: 3 },
  ],
});

const preview = (body: unknown) => request(ctx.http()).post('/v1/admin/settings/followerBands/preview').set(admin()).send(body as object);

describe('previewing a follower band change', () => {
  it('answers the moves for the proposed thresholds, not the stored ones', async () => {
    const stored = await request(ctx.http()).get('/v1/admin/settings').set(admin());
    expect(stored.status).toBe(200);
    const storedMoves = (stored.body.followerBandBoundaryMoves as Moves['followerBandBoundaryMoves']).map((row) => row.threshold);

    const res = await preview(bands(15_000));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const proposed = (res.body as Moves).followerBandBoundaryMoves;
    // 15,000 is the new boundary and it is not one of the stored ones, so a route answering from disk cannot
    // produce it.
    expect(proposed.some((row) => row.threshold === 15_000)).toBe(true);
    expect(storedMoves).not.toContain(15_000);
  });

  it('writes nothing: the stored setting is exactly what it was', async () => {
    const before = await request(ctx.http()).get('/v1/admin/settings').set(admin());
    await preview(bands(15_000));
    const after = await request(ctx.http()).get('/v1/admin/settings').set(admin());
    expect(after.body.followerBands).toEqual(before.body.followerBands);
    // And the row on disk did not move either, which is the claim the screen relies on.
    const [row] = await ctx.db.select().from(schema.platformSettings).where(eq(schema.platformSettings.key, 'followerBands'));
    if (row) expect(JSON.stringify(row.value)).not.toContain('15000');
  });

  it('counts the platforms that inherit Instagram, because their profiles move too', async () => {
    const res = await preview(bands(15_000));
    const moves = (res.body as Moves).followerBandBoundaryMoves;
    const platforms = new Set(moves.map((row) => row.platform));
    // One platform is configured, and every platform with verified accounts is affected.
    expect(platforms.size).toBeGreaterThan(1);
  });

  it('refuses bands the save would refuse, rather than previewing something unsaveable', async () => {
    const overlapping = {
      INSTAGRAM: [
        { name: 'NANO', labelAr: 'نانو', minFollowers: 1000, maxFollowers: 20_000, sortOrder: 0 },
        { name: 'MICRO', labelAr: 'مايكرو', minFollowers: 10_000, maxFollowers: 100_000, sortOrder: 1 },
      ],
    };
    const res = await preview(overlapping);
    expect(res.status).toBe(400);
  });

  it('is a platform read: the brand owner is refused', async () => {
    const res = await request(ctx.http())
      .post('/v1/admin/settings/followerBands/preview')
      .set({ Authorization: `Bearer ${seed.ownerToken}` })
      .send(bands(15_000));
    expect(res.status).toBe(403);
  });
});
