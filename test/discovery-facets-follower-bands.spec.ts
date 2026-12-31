import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSeededTestApp, headers, type TestCtx } from './helpers.js';
import { SettingsService } from '../src/modules/platform/settings.service.js';

/**
 * The follower bands reach the discovery screen as a list, so its chips can fill the follower boxes.
 *
 * The screen draws عدد المتابعين من/إلى as two boxes and wants the four ranges as chips. `followerBand` reached the
 * portal only as a field on one influencer, and the admin preview that knows the whole set is a route a brand cannot
 * call - so the chips had nothing to be drawn from. One field on the facets response the screen already fetches: no
 * new route, no new auth.
 *
 * Ordered here, on the server, and the test pins that: the console already sorts by floor, and a portal sorting the
 * same list by its own copy of the rule is how two screens start disagreeing.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof createSeededTestApp>>['seed'];

const brand = () => headers(seed.ownerToken, seed.brandId);
type Band = { name: string; labelAr: string; minFollowers: number; maxFollowers: number | null };
const facets = async (body: unknown = {}) => {
  const res = await request(ctx.http()).post('/v1/brand/influencers/facets').set(brand()).send(body as object);
  expect(res.status, String(res.text).slice(0, 300)).toBe(201);
  return res.body as { followerBands: Band[]; total: number; platforms: { platform: string; count: number }[] };
};

beforeAll(async () => {
  ({ ctx, seed } = await createSeededTestApp());
}, 240_000);
afterAll(async () => {
  await ctx.close();
});

describe('the follower bands on the facets response', () => {
  it('answers the four bands the setting holds, smallest floor first', async () => {
    const body = await facets();
    const stored = (await ctx.app.get(SettingsService).get('followerBands')).INSTAGRAM;
    const expected = [...stored]
      .sort((a, b) => a.minFollowers - b.minFollowers)
      .map(({ name, labelAr, minFollowers, maxFollowers }) => ({ name, labelAr, minFollowers, maxFollowers }));
    expect(body.followerBands).toEqual(expected);
    // The shape is the one a card already carries per influencer, so a chip and a card speak the same words.
    expect(Object.keys(body.followerBands[0]).sort()).toEqual(['labelAr', 'maxFollowers', 'minFollowers', 'name']);
    expect(body.followerBands.map((band) => band.minFollowers)).toEqual([...body.followerBands.map((band) => band.minFollowers)].sort((a, b) => a - b));
  });

  it('carries the bands even when the platform filter is set, because every platform inherits them', async () => {
    const body = await facets({ platformFilters: [{ platform: 'INSTAGRAM' }] });
    expect(body.followerBands.length).toBeGreaterThan(0);
    expect(body.followerBands.map((band) => band.name)).toContain('MEGA');
  });

  it('names the same bands the search response puts on a card', async () => {
    const search = await request(ctx.http()).post('/v1/brand/influencers/search').set(brand()).send({ pageSize: 50 });
    expect(search.status).toBe(201);
    const cardBands = (search.body.items as { followerBand: Band | null }[])
      .map((row) => row.followerBand)
      .filter((band): band is Band => Boolean(band));
    const list = (await facets()).followerBands;
    // Every chip a card can carry is in the list, with the same range - one setting, one answer.
    for (const band of cardBands) {
      const match = list.find((entry) => entry.name === band.name);
      expect(match, band.name).toBeTruthy();
      expect(match).toEqual(band);
    }
  });
});
