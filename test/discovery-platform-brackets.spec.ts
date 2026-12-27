import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { and, eq, inArray } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createSeededTestApp, headers, seededContext, type TestCtx } from './helpers.js';

/**
 * The rail filters inside a platform: a follower range and a content type, per platform.
 *
 * The frame draws the filter inside each platform, so a brand looking for TikTok creators in one bracket and
 * Instagram creators in another is one question. Both halves live on the account row - `followers` and the
 * `formats` list, which the linked-accounts screen already shows per account because a TikTok account and a
 * YouTube channel rarely make the same things - so an entry is one EXISTS over that row and nothing was added to
 * the schema for it.
 *
 * The entries are joined with AND. A brand that names two platforms is asking for people who have both, each
 * fitting what it wants there; an OR would answer with everyone who fits either, which is twice the brief.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ({ ctx, seed } = await createSeededTestApp());
}, 240_000);

afterAll(async () => {
  await ctx.close();
});

type Account = { platform: string; followers: number; formats?: string[] };

/** A visible profile with the accounts the case needs. */
async function profileWith(accounts: Account[], displayName?: string) {
  const [influencer] = await ctx.db
    .insert(schema.influencers)
    .values({
      displayName: displayName ?? `bracket-${Math.random().toString(36).slice(2, 8)}`,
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
      formats: account.formats ?? [],
      status: 'VERIFIED' as const,
    })),
  );
  return influencer.id;
}

const search = async (body: Record<string, unknown>) => {
  const res = await request(ctx.http()).post('/v1/brand/influencers/search').set(brand()).send({ page: 1, pageSize: 100, ...body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { items: { id: string }[]; total: number };
};

const ids = (result: { items: { id: string }[] }) => result.items.map((item) => item.id);

describe('per-platform brackets on the discovery search', () => {
  it('keeps only the creators inside the bracket on that platform', async () => {
    const inside = await profileWith([{ platform: 'TIKTOK', followers: 60_000 }]);
    const tooSmall = await profileWith([{ platform: 'TIKTOK', followers: 4_000 }]);
    const tooBig = await profileWith([{ platform: 'TIKTOK', followers: 900_000 }]);

    const result = await search({ platformFilters: [{ platform: 'TIKTOK', minFollowers: 50_000, maxFollowers: 100_000 }] });
    expect(ids(result)).toContain(inside);
    expect(ids(result)).not.toContain(tooSmall);
    expect(ids(result)).not.toContain(tooBig);
  });

  it('joins two platforms with AND: she must fit the bracket on each, not either', async () => {
    const both = await profileWith([
      { platform: 'TIKTOK', followers: 60_000 },
      { platform: 'INSTAGRAM', followers: 200_000 },
    ]);
    const onlyTiktok = await profileWith([{ platform: 'TIKTOK', followers: 60_000 }]);
    const wrongInstagram = await profileWith([
      { platform: 'TIKTOK', followers: 60_000 },
      { platform: 'INSTAGRAM', followers: 8_000 },
    ]);

    const result = await search({
      platformFilters: [
        { platform: 'TIKTOK', minFollowers: 50_000, maxFollowers: 100_000 },
        { platform: 'INSTAGRAM', minFollowers: 150_000 },
      ],
    });
    expect(ids(result)).toContain(both);
    expect(ids(result)).not.toContain(onlyTiktok);
    expect(ids(result)).not.toContain(wrongInstagram);
  });

  it('matches the content type on the account that carries it, not on the person', async () => {
    const reelsOnTiktok = await profileWith([{ platform: 'TIKTOK', followers: 70_000, formats: ['REEL'] }]);
    const storiesOnTiktok = await profileWith([{ platform: 'TIKTOK', followers: 70_000, formats: ['STORY'] }]);

    const result = await search({
      platformFilters: [{ platform: 'TIKTOK', minFollowers: 50_000, formats: ['REEL'] }],
    });
    expect(ids(result)).toContain(reelsOnTiktok);
    expect(ids(result)).not.toContain(storiesOnTiktok);
  });

  it('refuses a bracket whose floor is above its ceiling instead of quietly matching nobody', async () => {
    const res = await request(ctx.http())
      .post('/v1/brand/influencers/search')
      .set(brand())
      .send({ platformFilters: [{ platform: 'TIKTOK', minFollowers: 100, maxFollowers: 10 }] });
    expect(res.status).toBe(400);
  });

  it('leaves the unfiltered list exactly as it was when no brackets are sent', async () => {
    const without = await search({});
    const withEmpty = await search({ platformFilters: [] });
    expect(withEmpty.total).toBe(without.total);
  });
});

describe('the rail counts under the same brackets', () => {
  const facets = async (body: Record<string, unknown>) => {
    const res = await request(ctx.http()).post('/v1/brand/influencers/facets').set(brand()).send(body);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body as { total: number; platforms: { platform: string; count: number }[] };
  };
  const countOf = (result: { platforms: { platform: string; count: number }[] }, platform: string) =>
    result.platforms.find((row) => row.platform === platform)!.count;

  it('answers a platform its own bracket lifted and the other platforms\' brackets applied', async () => {
    // One person who fits the Instagram bracket and has a TikTok account of any size: she is what the TikTok
    // column counts when the brand is choosing TikTok, because the TikTok bracket is the thing being chosen.
    const bridge = await profileWith([
      { platform: 'INSTAGRAM', followers: 300_000 },
      { platform: 'TIKTOK', followers: 12_000 },
    ]);
    const instagramOnly = await profileWith([{ platform: 'INSTAGRAM', followers: 300_000 }]);

    const result = await facets({
      platformFilters: [{ platform: 'INSTAGRAM', minFollowers: 250_000 }],
    });
    // The total is the list's total, brackets applied.
    const list = await search({ platformFilters: [{ platform: 'INSTAGRAM', minFollowers: 250_000 }] });
    expect(result.total).toBe(list.total);
    expect(ids(list)).toContain(bridge);
    expect(ids(list)).toContain(instagramOnly);
    // The TikTok column lifts TikTok's own bracket (there is none here) and keeps the Instagram one, so it counts
    // exactly the people in the list who also have a verified TikTok account. Read from the rows rather than from a
    // literal, because the seeded database has people in it too and a count that only holds on an empty one is not
    // the property under test.
    const listIds = ids(list);
    const withTiktok = await ctx.db
      .select({ id: schema.influencerAccounts.influencerId })
      .from(schema.influencerAccounts)
      .where(
        and(
          eq(schema.influencerAccounts.status, 'VERIFIED'),
          eq(schema.influencerAccounts.platform, 'TIKTOK' as never),
          inArray(schema.influencerAccounts.influencerId, listIds),
        ),
      );
    expect(countOf(result, 'TIKTOK')).toBe(new Set(withTiktok.map((row) => row.id)).size);
  });
});
