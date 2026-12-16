import request from 'supertest';
import { and, eq } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * The discovery rail's numbers.
 *
 * The frame draws a count beside each platform, and the honest number this product can produce is a facet
 * count: how many profiles would remain if that platform were chosen. It is not a post count - there is no
 * post table, and `metric_snapshots` holds one row per account per day - and the test says so by counting
 * profiles rather than pretending to count posts.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 16);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

const brand = () => headers(seed.ownerToken, seed.brandId);

type Facets = { total: number; platformFilterApplied: boolean; platforms: { platform: string; count: number }[] };

const facets = async (body: unknown = {}) => {
  const res = await request(ctx.http()).post('/v1/brand/influencers/facets').set(brand()).send(body as object);
  expect(res.status).toBe(201);
  return res.body as Facets;
};

const searchTotal = async (body: Record<string, unknown>) => {
  const res = await request(ctx.http()).post('/v1/brand/influencers/search').set(brand()).send(body);
  expect(res.status).toBe(201);
  return res.body.total as number;
};

const countOf = (result: Facets, platform: string) => result.platforms.find((row) => row.platform === platform)!.count;

describe('the rail counts profiles per platform', () => {
  it('answers every platform in the catalog, including the ones with nobody in them', async () => {
    const result = await facets();
    expect(result.platforms.map((row) => row.platform)).toEqual(['INSTAGRAM', 'TIKTOK', 'SNAPCHAT', 'YOUTUBE', 'X', 'FACEBOOK']);
    for (const row of result.platforms) expect(row.count).toBeGreaterThanOrEqual(0);
    expect(result.platforms.some((row) => row.count > 0)).toBe(true);
  });

  it('agrees with the list it narrows: the same filter gives the same total', async () => {
    const filter = { type: 'condition', field: 'gender', op: 'eq', value: 'FEMALE' };
    const [rail, list] = await Promise.all([facets({ filter }), searchTotal({ filter })]);
    expect(rail.total).toBe(list);
    // A profile with channels on two platforms is counted in both, so the sum is never below the total.
    const sum = rail.platforms.reduce((acc, row) => acc + row.count, 0);
    expect(sum).toBeGreaterThanOrEqual(rail.total);
  });

  it('counts a verified channel and not an unverified one', async () => {
    const [target] = await ctx.db
      .select({ id: schema.influencers.id })
      .from(schema.influencers)
      .where(eq(schema.influencers.approvalStatus, 'APPROVED'))
      .limit(1);
    await ctx.db.delete(schema.influencerAccounts).where(eq(schema.influencerAccounts.influencerId, target!.id));

    const before = countOf(await facets(), 'INSTAGRAM');

    await ctx.db.insert(schema.influencerAccounts).values({
      influencerId: target!.id,
      platform: 'INSTAGRAM',
      handle: 'facet.pending',
      status: 'PENDING',
      followers: 5000,
      engagementRate: 3.1,
    });
    // A handle she typed and nobody checked is not a channel a brand can be shown, the same rule the card's
    // handle follows: the rail's number does not move.
    expect(countOf(await facets(), 'INSTAGRAM')).toBe(before);

    await ctx.db
      .update(schema.influencerAccounts)
      .set({ status: 'VERIFIED' })
      .where(and(eq(schema.influencerAccounts.influencerId, target!.id), eq(schema.influencerAccounts.handle, 'facet.pending')));
    expect(countOf(await facets(), 'INSTAGRAM')).toBe(before + 1);

    // A second channel on the same platform is still one profile: the rail counts people, and the list it
    // narrows draws one card per person.
    await ctx.db.insert(schema.influencerAccounts).values({
      influencerId: target!.id,
      platform: 'INSTAGRAM',
      handle: 'facet.second',
      status: 'VERIFIED',
      followers: 900,
    });
    expect(countOf(await facets(), 'INSTAGRAM')).toBe(before + 1);
  });
});

describe('the rail stays a way to switch platforms', () => {
  it('lifts the platform condition out of its own counts, so choosing one does not zero the others', async () => {
    const before = await facets();
    const other = before.platforms.find((row) => row.platform !== 'TIKTOK' && row.count > 0);
    // The seed has to give this assertion something to lose, or it passes on two zeroes.
    expect(other).toBeDefined();

    const chosen = await facets({ filter: { type: 'condition', field: 'platform', op: 'includesAny', value: ['TIKTOK'] } });
    expect(chosen.platformFilterApplied).toBe(false);
    expect(countOf(chosen, 'TIKTOK')).toBeGreaterThan(0);
    expect(countOf(chosen, other!.platform)).toBe(other!.count);
    // The total is the list's total, which the platform filter does narrow.
    expect(chosen.total).toBe(await searchTotal({ filter: { type: 'condition', field: 'platform', op: 'includesAny', value: ['TIKTOK'] } }));
    expect(chosen.total).toBeLessThanOrEqual(before.total);
  });

  it('keeps the rest of the filter on the counts, so it cannot offer a platform the filter excludes', async () => {
    const filter = {
      type: 'and',
      children: [
        { type: 'condition', field: 'platform', op: 'includesAny', value: ['INSTAGRAM', 'TIKTOK'] },
        { type: 'condition', field: 'gender', op: 'eq', value: 'MALE' },
      ],
    };
    const result = await facets({ filter });
    const males = await facets({ filter: { type: 'condition', field: 'gender', op: 'eq', value: 'MALE' } });
    // The gender condition survives the lift: the counts are the male profiles on each platform, not everyone.
    expect(countOf(result, 'INSTAGRAM')).toBe(countOf(males, 'INSTAGRAM'));
    expect(countOf(result, 'TIKTOK')).toBe(countOf(males, 'TIKTOK'));
    expect(result.total).toBe(await searchTotal({ filter }));
  });

  it('says so when the platform condition cannot be lifted, rather than counting something else', async () => {
    const filter = {
      type: 'or',
      children: [
        { type: 'condition', field: 'platform', op: 'includesAny', value: ['YOUTUBE'] },
        { type: 'condition', field: 'gender', op: 'eq', value: 'FEMALE' },
      ],
    };
    const result = await facets({ filter });
    // Lifting a branch out of an `or` would count rows the caller never asked for, so the filter stands and
    // the response says the platform condition is still in the numbers.
    expect(result.platformFilterApplied).toBe(true);
    expect(result.total).toBe(await searchTotal({ filter }));
  });
});
