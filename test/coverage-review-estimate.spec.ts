import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * «متوسط وقت المراجعة» on the coverage card: how long a review takes, and what the number rests on.
 *
 * The four ways to get this wrong are all pinned here. Counting a submission still waiting pulls the mean toward
 * whatever has been sitting longest. Counting a revision request measures a step, not a review. Drawing a mean over
 * one review is an invented figure wearing a decimal point. And quietly averaging everyone's reviews when the brand
 * has none of its own changes what the number means, so `basis` travels with it.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

const brand = () => headers(seed.ownerToken, seed.brandId);
const glowBrandId = () => seed.mixedCurrencyBrandId;
const glow = () => headers(seed.glowOwnerToken, seed.mixedCurrencyBrandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
  // The seed ships decided coverages, and the first case is about a brand with none. They are removed rather than
  // filtered in the read: the figure describes the brand's whole queue, not a subset of it.
  const ours = await ctx.db
    .select({ invitationId: schema.invitations.id })
    .from(schema.invitations)
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId));
  for (const row of ours) await ctx.db.delete(schema.coverages).where(eq(schema.coverages.invitationId, row.invitationId));
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

/**
 * A coverage on a brand's own invitation, submitted `submittedMinutes` ago and decided `reviewedMinutes` ago.
 *
 * `reviewedMinutes` null means it is still waiting, which is the case the estimate must not count.
 */
async function coverage(
  brandId: string,
  submittedMinutes: number,
  reviewedMinutes: number | null,
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'REVISION_REQUESTED' = 'APPROVED',
) {
  const [row] = await ctx.db
    .select({ invitationId: schema.invitations.id })
    .from(schema.invitations)
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
    .where(eq(schema.campaigns.brandId, brandId))
    .limit(1);
  expect(row, `the seed left no invitation on brand ${brandId}`).toBeDefined();
  const [created] = await ctx.db
    .insert(schema.coverages)
    .values({
      invitationId: row!.invitationId,
      platform: 'INSTAGRAM',
      format: 'POST',
      deliverableKey: `est-${Math.random().toString(36).slice(2, 10)}`,
      url: 'https://www.instagram.com/p/estimate/',
      status,
      feedback: status === 'REJECTED' ? 'the caption is off brand' : null,
      createdAt: minutesAgo(submittedMinutes),
      reviewedAt: reviewedMinutes === null ? null : minutesAgo(reviewedMinutes),
    } as never)
    .returning({ id: schema.coverages.id });
  return created!.id;
}

const read = (as: 'brand' | 'glow' = 'brand') =>
  request(ctx.http())
    .get('/v1/brand/coverages/search')
    .set(as === 'brand' ? brand() : glow());

describe('the review estimate', () => {
  it('says nothing rather than zero when the brand has no decided reviews', async () => {
    const res = await read();
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    expect(res.body.reviewEstimate).toEqual({ basis: 'brand', windowDays: 30, samples: 0, averageMinutes: null });
  });

  it('averages the brand\'s own decided reviews in minutes, and counts what it rests on', async () => {
    // Durations 60, 120, 180, 240 and 300 minutes: the mean is 180.
    await coverage(seed.brandId, 60, 0);
    await coverage(seed.brandId, 120, 0);
    await coverage(seed.brandId, 180, 0);
    await coverage(seed.brandId, 240, 0, 'REJECTED');
    await coverage(seed.brandId, 300, 0);
    const res = await read();
    expect(res.status).toBe(200);
    expect(res.body.reviewEstimate).toEqual({ basis: 'brand', windowDays: 30, samples: 5, averageMinutes: 180 });
  });

  it('does not count a submission still waiting, nor a revision request', async () => {
    // A row waiting for six hours would drag the mean to 300 minutes if it counted; a revision request is a step,
    // not the end of a review.
    await coverage(seed.brandId, 360, null, 'PENDING');
    await coverage(seed.brandId, 400, 0, 'REVISION_REQUESTED');
    const res = await read();
    expect(res.body.reviewEstimate).toMatchObject({ basis: 'brand', samples: 5, averageMinutes: 180 });
  });

  it('widens to every brand on the platform when the brand\'s own queue is too thin, and says so', async () => {
    // Four of its own is below the floor of five; the platform as a whole has those four plus the five above.
    await coverage(glowBrandId(), 30, 0);
    await coverage(glowBrandId(), 60, 0);
    await coverage(glowBrandId(), 90, 0);
    await coverage(glowBrandId(), 120, 0);
    const res = await read('glow');
    expect(res.status).toBe(200);
    expect(res.body.reviewEstimate.basis).toBe('platform');
    expect(res.body.reviewEstimate.samples).toBe(9);
    // (30 + 60 + 90 + 120 + 60 + 120 + 180 + 240 + 300) / 9 = 133.3 minutes.
    expect(res.body.reviewEstimate.averageMinutes).toBeCloseTo(133.3, 1);
  });
});
