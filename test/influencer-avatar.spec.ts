import request from 'supertest';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { resolveAvatar } from '../src/modules/influencers/influencers.service.js';
import { bestThumbnail } from '../src/modules/social/adapters/youtube.adapter.js';

/**
 * The avatar the card draws.
 *
 * He answered the missing-photo question with the rule: when the influencer has not uploaded a photo,
 * the photo comes from the first linked social account that has one. There is no upload surface and no
 * photo column, so this is the only path an avatar can take, and it must stay null when no account has
 * one: the portal falls back to initials, and a placeholder would be a picture of nobody.
 *
 * Nobody has a linked account on the live database yet, so this cannot be verified against real
 * grants. It is verified here against rows that stand in for them.
 */

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const h = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 3);
}, 120000);

afterAll(async () => {
  await ctx.close();
});

/** An influencer with the accounts given, each account carrying its avatar or null. */
async function influencerWith(
  name: string,
  accounts: { platform: 'YOUTUBE' | 'INSTAGRAM' | 'FACEBOOK' | 'TIKTOK' | 'X' | 'SNAPCHAT'; handle: string; avatarUrl: string | null }[],
) {
  const [row] = await ctx.db
    .insert(schema.influencers)
    .values({
      displayName: name,
      countryCode: 'EG',
      city: 'القاهرة',
      credibilityScore: 50,
      categories: ['fashion'],
      isVisible: true,
      approvalStatus: 'APPROVED',
    })
    .returning({ id: schema.influencers.id });
  for (const account of accounts) {
    await ctx.db.insert(schema.influencerAccounts).values({
      influencerId: row.id,
      platform: account.platform,
      handle: account.handle,
      followers: 1000,
      engagementRate: 2,
      avatarUrl: account.avatarUrl,
    });
  }
  return row.id;
}

const cardOf = async (id: string) => {
  const res = await request(ctx.http()).get(`/v1/brand/influencers/${id}`).set(h());
  expect(res.status).toBe(200);
  return res.body;
};

describe('the avatar on the influencer card', () => {
  it('takes the first linked account that has one, in the product platform order', async () => {
    const id = await influencerWith('صاحبة الصورة', [
      { platform: 'SNAPCHAT', handle: 'snap_avatar_1', avatarUrl: 'https://cdn.example/snap.jpg' },
      // YouTube is first in the order but has no picture, so it is passed over rather than drawn empty.
      { platform: 'YOUTUBE', handle: 'yt_avatar_1', avatarUrl: null },
      { platform: 'INSTAGRAM', handle: 'ig_avatar_1', avatarUrl: 'https://cdn.example/ig.jpg' },
      { platform: 'TIKTOK', handle: 'tt_avatar_1', avatarUrl: 'https://cdn.example/tt.jpg' },
    ]);
    expect((await cardOf(id)).avatarUrl).toBe('https://cdn.example/ig.jpg');
  });

  it('prefers YouTube over every other platform when YouTube has one', async () => {
    // Instagram is second in the order and does have a picture, so this case can only pass if YouTube
    // really outranks it rather than merely being first in the list.
    const id = await influencerWith('صاحب يوتيوب', [
      { platform: 'INSTAGRAM', handle: 'ig_avatar_2', avatarUrl: 'https://cdn.example/ig2.jpg' },
      { platform: 'TIKTOK', handle: 'tt_avatar_2', avatarUrl: 'https://cdn.example/tt2.jpg' },
      { platform: 'YOUTUBE', handle: 'yt_avatar_2', avatarUrl: 'https://cdn.example/yt2.jpg' },
    ]);
    expect((await cardOf(id)).avatarUrl).toBe('https://cdn.example/yt2.jpg');
  });

  it('stays null when no linked account has one, so the portal can draw initials', async () => {
    const id = await influencerWith('بلا صورة', [
      { platform: 'INSTAGRAM', handle: 'ig_avatar_3', avatarUrl: null },
      { platform: 'X', handle: 'x_avatar_3', avatarUrl: null },
    ]);
    expect((await cardOf(id)).avatarUrl).toBeNull();
  });

  it('carries the avatar on the account rows and on the discovery row too', async () => {
    const id = await influencerWith('صاحبة حسابين', [
      { platform: 'FACEBOOK', handle: 'fb_avatar_4', avatarUrl: 'https://cdn.example/fb4.jpg' },
    ]);
    const card = await cardOf(id);
    expect(card.accounts.find((a: any) => a.handle === 'fb_avatar_4').avatarUrl).toBe('https://cdn.example/fb4.jpg');

    const res = await request(ctx.http())
      .post('/v1/brand/influencers/search')
      .set(h())
      .send({ pageSize: 100, filter: { type: 'condition', field: 'followers', op: 'gte', value: 0 } } as never);
    expect(res.status).toBe(201);
    const row = res.body.items.find((item: any) => item.id === id);
    expect(row.avatarUrl).toBe('https://cdn.example/fb4.jpg');
  });

  it('skips a higher-ranked account that has no picture on the discovery row too', async () => {
    // The search row resolves the avatar in SQL and the profile resolves it in memory: this case fails
    // if the SQL ever stops filtering out accounts whose avatar is null.
    const id = await influencerWith('يوتيوب بلا صورة', [
      { platform: 'YOUTUBE', handle: 'yt_avatar_5', avatarUrl: null },
      { platform: 'INSTAGRAM', handle: 'ig_avatar_5', avatarUrl: 'https://cdn.example/ig5.jpg' },
    ]);
    const res = await request(ctx.http())
      .post('/v1/brand/influencers/search')
      .set(h())
      .send({ pageSize: 100, filter: { type: 'condition', field: 'followers', op: 'gte', value: 0 } } as never);
    expect(res.status).toBe(201);
    expect(res.body.items.find((item: any) => item.id === id).avatarUrl).toBe('https://cdn.example/ig5.jpg');
  });
});

describe('the avatar rule itself', () => {
  it('ranks platforms the same way the SQL does', () => {
    expect(
      resolveAvatar([
        { platform: 'SNAPCHAT', avatarUrl: 's' },
        { platform: 'FACEBOOK', avatarUrl: 'f' },
        { platform: 'YOUTUBE', avatarUrl: 'y' },
      ]),
    ).toBe('y');
    expect(resolveAvatar([{ platform: 'X', avatarUrl: null }])).toBeNull();
    expect(resolveAvatar([])).toBeNull();
  });

  it('takes the largest thumbnail YouTube published and null when it published none', () => {
    expect(
      bestThumbnail({
        default: { url: 'd' },
        medium: { url: 'm' },
        high: { url: 'h' },
      }),
    ).toBe('h');
    expect(bestThumbnail({ default: { url: 'd' } })).toBe('d');
    expect(bestThumbnail({})).toBeNull();
    expect(bestThumbnail(undefined)).toBeNull();
  });
});
