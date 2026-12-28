import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSeededTestApp, dayFrom, headers, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * الفئة on the offers table is the band discovery drew, not the hand-set column.
 *
 * The frame prints a tier beside every invited influencer. The stored `influencers.tier` column is obsolete - it was
 * typed in by hand and nothing recomputes it - so serving it here would label one person two different ways on two
 * screens a click apart: «ماكرو» on the card that led the brand here, whatever the column happened to say on the row.
 * These tests hold the payload to the computed band by giving the row a stored tier that disagrees with its numbers.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof createSeededTestApp>>['seed'];
const brand = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ({ ctx, seed } = await createSeededTestApp());
}, 240_000);

afterAll(async () => {
  await ctx.close();
});

/** A profile whose verified channel puts it in band B (25k followers, 2% engagement), with a stored tier saying A. */
async function influencer(input: { followers: number; engagementRate: number | null; storedTier: string; verified?: boolean }) {
  const [row] = await ctx.db
    .insert(schema.influencers)
    .values({
      displayName: `tier-${Math.random().toString(36).slice(2, 8)}`,
      countryCode: 'EG',
      city: 'القاهرة',
      isVisible: true,
      approvalStatus: 'APPROVED',
      tier: input.storedTier as never,
    })
    .returning({ id: schema.influencers.id });
  await ctx.db.insert(schema.influencerAccounts).values({
    influencerId: row.id,
    platform: 'INSTAGRAM' as never,
    handle: `ig_${Math.random().toString(36).slice(2, 8)}`,
    followers: input.followers,
    engagementRate: input.engagementRate,
    status: (input.verified === false ? 'PENDING' : 'VERIFIED') as never,
  });
  return row.id;
}

async function campaign() {
  const created = await request(ctx.http())
    .post('/v1/brand/campaigns')
    .set(brand())
    .send({deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], 
      name: `حملة الفئة ${Math.random().toString(36).slice(2, 6)}`,
      startsOn: dayFrom(1),
      endsOn: dayFrom(21),
      compensation: 'CASH',
      budget: 50_000,
      paymentModel: 'CAMPAIGN_TOTAL',
      landingUrl: 'https://example.com/landing',
      branchIds: [seed.branchIds[0]],
    });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  for (const status of ['AWAITING_APPROVAL', 'COLLECTING_RESPONSES']) {
    const moved = await request(ctx.http()).post(`/v1/brand/campaigns/${created.body.id}/status`).set(brand()).send({ status });
    expect(moved.status, JSON.stringify(moved.body)).toBe(201);
  }
  return created.body.id as string;
}

async function invite(campaignId: string, influencerId: string) {
  await ctx.db.insert(schema.invitations).values({
    campaignId,
    influencerId,
    branchId: seed.branchIds[0],
    status: 'PENDING',
    offerNet: null,
    offerSource: 'NONE',
    expiresAt: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000),
  });
}

const rowsFor = async (campaignId: string) => {
  const res = await request(ctx.http()).get(`/v1/brand/campaigns/${campaignId}`).set(brand());
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.invitations as { influencerId: string; tier: string | null }[];
};

describe('the offers table tier', () => {
  it('is the band her numbers earn, even when the stored column says otherwise', async () => {
    const id = await influencer({ followers: 30_000, engagementRate: 2.5, storedTier: 'A' });
    const campaignId = await campaign();
    await invite(campaignId, id);

    const row = (await rowsFor(campaignId)).find((item) => item.influencerId === id);
    // 30k followers and 2.5% clears band B (25k / 2%) and not band A (100k / 3%): B, not the 'A' written on the row.
    expect(row?.tier).toBe('B');
  });

  it('is the same value the discovery card draws for that person', async () => {
    const id = await influencer({ followers: 30_000, engagementRate: 2.5, storedTier: 'C' });
    const campaignId = await campaign();
    await invite(campaignId, id);

    const res = await request(ctx.http())
      .post('/v1/brand/influencers/search')
      .set(brand())
      .send({ page: 1, pageSize: 100, sort: 'FOLLOWERS' });
    expect(res.status).toBe(201);
    const card = (res.body.items as { id: string; tier: string | null }[]).find((item) => item.id === id);
    const row = (await rowsFor(campaignId)).find((item) => item.influencerId === id);
    // The whole point of computing it here: two screens, one answer.
    expect(row?.tier).toBe(card?.tier);
    expect(row?.tier).toBe('B');
  });

  it('counts only a verified channel, so a typed handle cannot lift somebody into a tier', async () => {
    const id = await influencer({ followers: 500_000, engagementRate: 9, storedTier: 'A', verified: false });
    const campaignId = await campaign();
    await invite(campaignId, id);

    const row = (await rowsFor(campaignId)).find((item) => item.influencerId === id);
    // With no verified channel she meets no band and takes the floor - band C - rather than the A her unverified
    // 500k would have bought.
    expect(row?.tier).toBe('C');
  });

  it('reads her largest channel and her best engagement across all of them', async () => {
    const [person] = await ctx.db
      .insert(schema.influencers)
      .values({
        displayName: `tier-${Math.random().toString(36).slice(2, 8)}`,
        countryCode: 'EG',
        city: 'القاهرة',
        isVisible: true,
        approvalStatus: 'APPROVED',
        tier: 'C' as never,
      })
      .returning({ id: schema.influencers.id });
    await ctx.db.insert(schema.influencerAccounts).values([
      { influencerId: person.id, platform: 'TIKTOK' as never, handle: `tt_${Math.random().toString(36).slice(2, 8)}`, followers: 120_000, engagementRate: 1, status: 'VERIFIED' as never },
      { influencerId: person.id, platform: 'INSTAGRAM' as never, handle: `ig_${Math.random().toString(36).slice(2, 8)}`, followers: 5_000, engagementRate: 4, status: 'VERIFIED' as never },
    ]);
    const campaignId = await campaign();
    await invite(campaignId, person.id);

    const row = (await rowsFor(campaignId)).find((item) => item.influencerId === person.id);
    // 120k followers from TikTok with Instagram's 4% engagement clears band A: the numbers are read per profile, not
    // per channel, exactly as her profile reads them.
    expect(row?.tier).toBe('A');
  });
});
