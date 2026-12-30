import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { bandForFollowers } from '../src/modules/influencers/influencers.service.js';
import { bandsForPlatform, SettingsService } from '../src/modules/platform/settings.service.js';
import { createSeededTestApp, type TestCtx } from './helpers.js';

/**
 * The admin influencer directory carries her follower band, and filters on it (#322's sibling card).
 *
 * The bands are a setting, per platform, and the chip the screen draws has to be the same answer the filter uses -
 * otherwise a filter returns rows that do not show the band they were selected for. So the assertions here are two
 * halves of one rule: the field says what `bandForFollowers` says, and the filter returns exactly the rows whose
 * field says the name that was asked for.
 *
 * One band per person, from her largest verified channel, and the platform filter does not move it. The person in the
 * middle of it has 5,000 followers on Instagram and 600,000 on TikTok, so she is ميجا on both the unfiltered list and
 * the list narrowed to Instagram: a chip that changed when somebody narrowed a list would read as a bug, and the row
 * draws one chip with no platform beside it.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof createSeededTestApp>>['seed'];
let mixedId: string;
let tinyId: string;

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });
const list = (query = '') =>
  request(ctx.http()).get(`/v1/admin/influencers?pageSize=100&${query}`).set(admin());

type Row = { id: string; followerBand: { name: string; labelAr: string; minFollowers: number; maxFollowers: number | null } | null };

beforeAll(async () => {
  ({ ctx, seed } = await createSeededTestApp());

  const [first] = await ctx.db.select({ id: schema.influencers.id }).from(schema.influencers).limit(1);
  const [second] = await ctx.db.select({ id: schema.influencers.id }).from(schema.influencers).limit(1).offset(1);
  mixedId = first.id;
  tinyId = second.id;

  // Two verified channels that disagree about her size, which is the whole reason the band belongs to a platform.
  await ctx.db.delete(schema.influencerAccounts).where(eq(schema.influencerAccounts.influencerId, mixedId));
  await ctx.db.insert(schema.influencerAccounts).values([
    { influencerId: mixedId, platform: 'INSTAGRAM', handle: 'band.ig', followers: 5_000, status: 'VERIFIED' },
    { influencerId: mixedId, platform: 'TIKTOK', handle: 'band.tt', followers: 600_000, status: 'VERIFIED' },
  ]);

  // Below the lowest band's floor, so no band contains her and the row says so rather than picking the nearest one.
  await ctx.db.delete(schema.influencerAccounts).where(eq(schema.influencerAccounts.influencerId, tinyId));
  await ctx.db.insert(schema.influencerAccounts).values({
    influencerId: tinyId,
    platform: 'INSTAGRAM',
    handle: 'band.tiny',
    followers: 500,
    status: 'VERIFIED',
  });
}, 240_000);

afterAll(async () => {
  await ctx.close();
});

describe('the follower band on the directory row', () => {
  it('reads her band off her largest verified channel, through the same function discovery uses', async () => {
    const res = await list();
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    const followerBands = await ctx.app.get(SettingsService).get('followerBands');
    const bands = bandsForPlatform(followerBands, 'TIKTOK');

    const row = (res.body.items as Row[]).find((item) => item.id === mixedId);
    expect(row).toBeTruthy();
    // 600,000 on TikTok, read against the bands TikTok inherits from Instagram: the open-ended top band.
    expect(row!.followerBand).toEqual(bandForFollowers(bands, 600_000));
    expect(row!.followerBand?.name).toBe('MEGA');
  });

  it('keeps her band when the list is narrowed to another platform, because the chip is one value', async () => {
    const res = await list('platform=INSTAGRAM');
    expect(res.status).toBe(200);
    const row = (res.body.items as Row[]).find((item) => item.id === mixedId);
    expect(row).toBeTruthy();
    // Her largest verified channel is TikTok at 600,000 whatever the list is filtered by: 5,000 on Instagram does not
    // re-band her, because the row has one chip and no platform beside it.
    expect(row!.followerBand?.name).toBe('MEGA');
  });

  it('says null when no band contains her, rather than picking the nearest one', async () => {
    const res = await list();
    const row = (res.body.items as Row[]).find((item) => item.id === tinyId);
    expect(row).toBeTruthy();
    expect(row!.followerBand).toBeNull();
  });
});

describe('the follower band filter', () => {
  it('returns exactly the rows whose chip carries the band that was asked for', async () => {
    const all = await list();
    expect(all.status).toBe(200);
    const rows = all.body.items as Row[];
    const names = [...new Set(rows.map((row) => row.followerBand?.name).filter((name): name is string => Boolean(name)))];
    expect(names.length).toBeGreaterThan(0);

    for (const name of names) {
      const filtered = await list(`followerBand=${name}`);
      expect(filtered.status, name).toBe(200);
      const expected = rows.filter((row) => row.followerBand?.name === name).map((row) => row.id).sort();
      expect((filtered.body.items as Row[]).map((row) => row.id).sort(), name).toEqual(expected);
      // The count is the filtered count, not the platform's: a total that ignores the filter is a page that lies.
      expect(filtered.body.total, name).toBe(expected.length);
    }
  });

  it('selects on that one value, and a platform filter only narrows which rows appear', async () => {
    // She is ميجا by her largest verified channel, so the نانو filter never returns her - not even narrowed to the
    // platform where she is small, because that is not the band her chip shows.
    const asNano = await list('followerBand=NANO');
    expect((asNano.body.items as Row[]).map((row) => row.id)).not.toContain(mixedId);
    const asNanoOnInstagram = await list('platform=INSTAGRAM&followerBand=NANO');
    expect((asNanoOnInstagram.body.items as Row[]).map((row) => row.id)).not.toContain(mixedId);

    // And the ميجا filter returns her, with or without the platform filter: the two answers agree with her chip.
    const asMega = await list('followerBand=MEGA');
    expect((asMega.body.items as Row[]).map((row) => row.id)).toContain(mixedId);
    const asMegaOnInstagram = await list('platform=INSTAGRAM&followerBand=MEGA');
    expect((asMegaOnInstagram.body.items as Row[]).map((row) => row.id)).toContain(mixedId);
  });

  it('returns nothing for a name no band carries, rather than everybody', async () => {
    const res = await list('followerBand=NOT_A_BAND');
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([]);
    expect(res.body.total).toBe(0);
  });

  it('never returns a person no band contains, whatever name is asked for', async () => {
    for (const name of ['NANO', 'MICRO', 'MACRO', 'MEGA']) {
      const res = await list(`followerBand=${name}`);
      expect((res.body.items as Row[]).map((row) => row.id), name).not.toContain(tinyId);
    }
  });
});
