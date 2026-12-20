import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { bandsForPlatform, DEFAULT_BAND_PLATFORM, SettingsService } from '../src/modules/platform/settings.service.js';
import { bandForFollowers } from '../src/modules/influencers/influencers.service.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * The follower bands are per platform, and their boundaries are inclusive at both ends.
 *
 * Two things the frame decided. «حدود تصنيف المؤثرين (Instagram)» puts the thresholds on a platform, so the
 * setting is a map rather than one global list - and a platform with no list of its own reads Instagram's, which
 * is inheritance and not "not configured". And 1000-10000 then 10001-100000 puts exactly 10,000 in the lower
 * band, where `>= min && < max` used to put it in the upper one; a person reading "1000-10000" believes the
 * second.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const settings = () => ctx.app.get(SettingsService);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx);
}, 240000);

afterAll(async () => {
  await ctx.close();
});

describe('the follower bands as the frame draws them', () => {
  it('counts a person standing exactly on a boundary in the band that ends there', () => {
    const bands = [
      { name: 'NANO', labelAr: 'نانو', minFollowers: 1000, maxFollowers: 10000, sortOrder: 0 },
      { name: 'MICRO', labelAr: 'مايكرو', minFollowers: 10001, maxFollowers: 100000, sortOrder: 1 },
    ];
    // The case that changed: exactly 10,000 is Nano, not Micro.
    expect(bandForFollowers(bands, 10_000)?.name).toBe('NANO');
    expect(bandForFollowers(bands, 10_001)?.name).toBe('MICRO');
    expect(bandForFollowers(bands, 999)?.name).toBeUndefined();
  });

  it('reads Instagram for a platform that has no list of its own, rather than reading nothing', () => {
    const stored = { INSTAGRAM: [{ name: 'NANO', labelAr: 'نانو', minFollowers: 0, maxFollowers: 1000, sortOrder: 0 }] };
    expect(bandsForPlatform(stored, 'INSTAGRAM')).toHaveLength(1);
    // Inheritance, deliberately: an empty list here would leave every profile on that platform band-less.
    expect(bandsForPlatform(stored, 'TIKTOK')).toHaveLength(1);
    expect(bandsForPlatform(stored, null)).toHaveLength(1);
    expect(DEFAULT_BAND_PLATFORM).toBe('INSTAGRAM');
  });

  it('takes a per-platform list and uses that platform\'s own thresholds', async () => {
    const before = await settings().get('followerBands');
    await settings().set('followerBands', {
      ...before,
      TIKTOK: [{ name: 'TINY', labelAr: 'صغير', minFollowers: 0, maxFollowers: 500, sortOrder: 0 }],
    });
    const stored = await settings().get('followerBands');
    expect(stored.TIKTOK.map((band) => band.name)).toEqual(['TINY']);
    // Instagram is untouched by setting another platform's list.
    expect(stored.INSTAGRAM.map((band) => band.name)).toEqual(['NANO', 'MICRO', 'MACRO', 'MEGA']);
  });

  it('still accepts the shape it had before it was per platform, and reads it as Instagram\'s', async () => {
    // The stored value on production is a bare list. Reading it as Instagram's is what makes this additive.
    await settings().set('followerBands', [{ name: 'ONLY', labelAr: 'وحيد', minFollowers: 0, maxFollowers: null, sortOrder: 0 }]);
    const stored = await settings().get('followerBands');
    expect(stored.INSTAGRAM.map((band) => band.name)).toEqual(['ONLY']);
    expect(bandsForPlatform(stored, 'SNAPCHAT').map((band) => band.name)).toEqual(['ONLY']);
  });

  it('tells the settings screen how many profiles each boundary would move', async () => {
    const res = await request(ctx.http()).get('/v1/admin/settings').set({ Authorization: `Bearer ${seed.adminToken}` });
    expect(res.status).toBe(200);
    const moves = res.body.followerBandBoundaryMoves as { platform: string; threshold: number; profiles: number }[];
    expect(Array.isArray(moves)).toBe(true);
    expect(moves.length).toBeGreaterThan(0);

    // The figure is computed from the same accounts the band is: put one profile exactly on a boundary and the
    // number beside that threshold goes up by one.
    const platform = moves[0].platform;
    const threshold = moves[0].threshold;
    const [account] = await ctx.db
      .select({ id: schema.influencerAccounts.id, influencerId: schema.influencerAccounts.influencerId })
      .from(schema.influencerAccounts)
      .where(eq(schema.influencerAccounts.status, 'VERIFIED'))
      .limit(1);
    const [before] = await ctx.db
      .select({ followers: schema.influencerAccounts.followers })
      .from(schema.influencerAccounts)
      .where(eq(schema.influencerAccounts.id, account.id));
    await ctx.db.update(schema.influencerAccounts).set({ platform: platform as never, followers: threshold }).where(eq(schema.influencerAccounts.id, account.id));
    try {
      const after = await request(ctx.http()).get('/v1/admin/settings').set({ Authorization: `Bearer ${seed.adminToken}` });
      const row = (after.body.followerBandBoundaryMoves as { platform: string; threshold: number; profiles: number }[]).find(
        (entry) => entry.platform === platform && entry.threshold === threshold,
      );
      const was = moves.find((entry) => entry.platform === platform && entry.threshold === threshold)!.profiles;
      expect(row!.profiles).toBe(was + (before.followers === threshold ? 0 : 1));
    } finally {
      await ctx.db.update(schema.influencerAccounts).set({ followers: before.followers }).where(eq(schema.influencerAccounts.id, account.id));
    }
  });
});
