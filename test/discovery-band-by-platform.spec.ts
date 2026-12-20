import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { schema } from '../src/db/db.js';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';

/**
 * A card's band belongs to the platform the view is filtered by.
 *
 * The frame gives discovery a platform filter, and a person can be ميجا on TikTok and نانو on Instagram. Banding
 * her by her largest channel while the view is filtered to another platform puts a wrong number on the screen -
 * «ميجا» in a list of Instagram accounts - so the band follows the filter, and falls back to her largest channel
 * when the view is not narrowed to one platform.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx);
}, 240000);

afterAll(async () => {
  await ctx.close();
});

/** A visible profile with one account per platform at the given follower counts. */
async function profileWith(accounts: { platform: string; followers: number }[]) {
  const [influencer] = await ctx.db
    .insert(schema.influencers)
    .values({
      displayName: `band-${Math.random().toString(36).slice(2, 8)}`,
      countryCode: 'EG',
      city: 'القاهرة',
      isVisible: true,
      approvalStatus: 'APPROVED',
    })
    .returning({ id: schema.influencers.id });
  await ctx.db.insert(schema.influencerAccounts).values(
    accounts.map((account) => ({
      influencerId: influencer.id,
      platform: account.platform as never,
      handle: `${account.platform.toLowerCase()}_${Math.random().toString(36).slice(2, 8)}`,
      followers: account.followers,
      status: 'VERIFIED' as const,
    })),
  );
  return influencer.id;
}

const cardFor = async (filter: unknown, id: string) => {
  const res = await request(ctx.http())
    .post('/v1/brand/influencers/search')
    .set(brand())
    .send({ page: 1, pageSize: 100, sort: 'FOLLOWERS', ...(filter ? { filter } : {}) });
  // A POST: the route answers 201.
  expect(res.status).toBe(201);
  const card = (res.body.items as { id: string; followerBand: { name: string } | null }[]).find((item) => item.id === id);
  if (!card) throw new Error('the profile this test created is not in the list');
  return card;
};

// The platform condition the discovery rail sends: `includesAny` over a list of platforms.
const platformFilter = (platform: string) => ({ type: 'condition', field: 'platform', op: 'includesAny', value: [platform] });

describe('the band a discovery card draws', () => {
  it('comes from the filtered platform, not from her largest channel', async () => {
    // 200,000 on TikTok and 5,000 on Instagram: ميجا in one view, نانو in the other.
    const id = await profileWith([
      { platform: 'TIKTOK', followers: 200_000 },
      { platform: 'INSTAGRAM', followers: 5_000 },
    ]);

    const onInstagram = await cardFor(platformFilter('INSTAGRAM'), id);
    expect(onInstagram.followerBand?.name).toBe('NANO');

    const onTikTok = await cardFor(platformFilter('TIKTOK'), id);
    expect(onTikTok.followerBand?.name).toBe('MACRO');
  });

  it('comes from her largest channel when the view is not narrowed to one platform', async () => {
    const id = await profileWith([
      { platform: 'TIKTOK', followers: 200_000 },
      { platform: 'INSTAGRAM', followers: 5_000 },
    ]);
    const unfiltered = await cardFor(null, id);
    expect(unfiltered.followerBand?.name).toBe('MACRO');
  });

  it('reads the platform\'s own bands when that platform has been given its own thresholds', async () => {
    // A platform with its own list: 5,000 followers is «صغير» on this list and نانو on Instagram's.
    const { SettingsService } = await import('../src/modules/platform/settings.service.js');
    const settings = ctx.app.get(SettingsService);
    const before = await settings.get('followerBands');
    await settings.set('followerBands', {
      ...before,
      INSTAGRAM: [{ name: 'TINY', labelAr: 'صغير', minFollowers: 0, maxFollowers: 10_000, sortOrder: 0 }],
    });
    try {
      const id = await profileWith([{ platform: 'INSTAGRAM', followers: 5_000 }]);
      const card = await cardFor(platformFilter('INSTAGRAM'), id);
      expect(card.followerBand?.name).toBe('TINY');
    } finally {
      await settings.set('followerBands', before);
    }
  });
});
