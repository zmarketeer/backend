import request from 'supertest';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { SettingsService } from '../src/modules/platform/settings.service.js';

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
const brand = () => headers(seed.ownerToken, seed.brandId);
const settings = () => ctx.app.get(SettingsService);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 6);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('follower bands', () => {
  it('ships four bands, ordered, with Arabic labels', async () => {
    const stored = await settings().get('followerBands');
    // Per platform: Instagram ships the four bands the product has always had, and every other platform reads
    // them until it is given its own.
    const bands = stored.INSTAGRAM;
    expect(bands.map((b) => b.name)).toEqual(['NANO', 'MICRO', 'MACRO', 'MEGA']);
    expect(bands.map((b) => b.labelAr)).toEqual(['نانو', 'مايكرو', 'ماكرو', 'ميجا']);
    expect(bands[0]).toMatchObject({ minFollowers: 1000, maxFollowers: 10000 });
    expect(bands[3].maxFollowers).toBeNull();
  });

  it('derives the band from the largest channel', async () => {
    const res = await request(ctx.http()).get(`/v1/brand/influencers/${seed.influencerProfileId}`).set(brand());
    expect(res.status).toBe(200);
    expect(res.body.followerBand).not.toBeNull();
    expect(res.body.followerBand).toMatchObject({ name: expect.any(String), labelAr: expect.any(String) });
    const largest = Math.max(...res.body.accounts.map((a: any) => a.followers));
    const band = res.body.followerBand;
    expect(largest).toBeGreaterThanOrEqual(band.minFollowers);
    // Inclusive at both ends: a person with exactly the boundary count is in the band that ends there.
    if (band.maxFollowers !== null) expect(largest).toBeLessThanOrEqual(band.maxFollowers);
  });

  it('returns null for a profile outside every band rather than the nearest one', async () => {
    await settings().set('followerBands', [
      { name: 'HUGE', labelAr: 'ضخم', minFollowers: 50_000_000, maxFollowers: null, sortOrder: 0 },
    ]);
    const res = await request(ctx.http()).get(`/v1/brand/influencers/${seed.influencerProfileId}`).set(brand());
    expect(res.body.followerBand).toBeNull();
  });

  it('refuses overlapping bands and a band that ends below where it starts', async () => {
    await expect(
      settings().set('followerBands', [
        { name: 'A', labelAr: 'أ', minFollowers: 0, maxFollowers: 1000, sortOrder: 0 },
        { name: 'B', labelAr: 'ب', minFollowers: 500, maxFollowers: 2000, sortOrder: 1 },
      ]),
    ).rejects.toThrow();
    await expect(
      settings().set('followerBands', [{ name: 'A', labelAr: 'أ', minFollowers: 1000, maxFollowers: 1000, sortOrder: 0 }]),
    ).rejects.toThrow();
  });

  it('is reachable on the admin settings endpoint', async () => {
    const res = await request(ctx.http()).get('/v1/admin/settings').set({ Authorization: `Bearer ${seed.adminToken}` });
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('followerBands');
  });
});
