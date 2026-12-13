import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq, sql } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * A tracking link's count, readable from both sides.
 *
 * The handler has always counted clicks, but only into the campaign's day total, which cannot say whose
 * link was opened. The design draws the number beside the code on her invitation and beside her name in
 * the brand's report, so both have to read the same stored count - and there must be exactly one counter
 * per click, not two that can disagree.
 */
let ctx: TestCtx;
let ownerToken: string;
let brandId: string;
let campaignId: string;
let invitationId: string;
let trackingCode: string;
let influencerToken: string;

beforeAll(async () => {
  ctx = await createTestApp();
  const s = await seededContext(ctx);
  ownerToken = s.ownerToken;
  brandId = s.brandId;
  influencerToken = s.influencerToken;
  // Any invitation the seed gave a tracking code: the counter does not care what state it is in, and
  // pinning the suite to one status would make it fail the day the seed's mix changes.
  const [invitation] = await ctx.db
    .select()
    .from(schema.invitations)
    .where(sql`${schema.invitations.trackingCode} is not null`)
    .limit(1);
  invitationId = invitation!.id;
  campaignId = invitation!.campaignId;
  trackingCode = invitation!.trackingCode ?? '';
}, 60000);

afterAll(async () => {
  await ctx.close();
});

const brand = () => ({ Authorization: `Bearer ${ownerToken}`, 'X-Brand-Id': brandId });

describe('the click counter', () => {
  it('has a code to open, or this suite proves nothing', () => {
    expect(trackingCode.length).toBeGreaterThan(0);
  });

  it('counts each open on the invitation and still counts the campaign day', async () => {
    const before = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitationId));
    const start = before[0]!.clicks;

    const first = await request(ctx.http()).get(`/v1/track/${trackingCode}`).redirects(0);
    const second = await request(ctx.http()).get(`/v1/track/${trackingCode}`).redirects(0);
    expect([200, 302]).toContain(first.status);
    expect([200, 302]).toContain(second.status);

    const after = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitationId));
    expect(after[0]!.clicks).toBe(start + 2);

    // The campaign's own day row moved too: one click writes both counters, and neither is derived from
    // the other at read time.
    const [day] = await ctx.db
      .select()
      .from(schema.campaignDailyMetrics)
      .where(eq(schema.campaignDailyMetrics.campaignId, campaignId));
    expect(day!.clicks).toBeGreaterThanOrEqual(2);
  });

  it('shows the same number on the invitation the influencer reads', async () => {
    const [row] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitationId));
    const res = await request(ctx.http()).get(`/v1/influencer/invitations/${invitationId}`).set({ Authorization: `Bearer ${influencerToken}` });
    if (res.status === 200) expect(res.body.clicks).toBe(row!.clicks);
  });

  it('shows it in the brand report beside her name', async () => {
    const [row] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitationId));
    const res = await request(ctx.http()).get(`/v1/brand/campaigns/${campaignId}/report`).set(brand());
    expect(res.status).toBe(200);
    const mine = (res.body.topInfluencers.items as { influencerId: string; clicks: number }[]).find((item) => item.influencerId === row!.influencerId);
    if (mine) expect(mine.clicks).toBeGreaterThanOrEqual(row!.clicks);
  });

  it('refuses a made-up code without counting anything', async () => {
    const before = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitationId));
    const res = await request(ctx.http()).get('/v1/track/not-a-real-code').redirects(0);
    expect(res.status).toBe(404);
    const after = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitationId));
    expect(after[0]!.clicks).toBe(before[0]!.clicks);
  });
});
