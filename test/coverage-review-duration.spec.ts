import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';

/**
 * How long a review takes, measured by review time and honest about an empty window.
 *
 * The screen prints «متوسط وقت المراجعة», and there are three wrong ways to answer it: compute it in the browser from
 * one page of rows, count by submission time (which counts work nobody has looked at and misses work just done), or
 * draw a zero when nothing was reviewed. So the read counts by review time over a stated window, and answers null
 * with a zero count when the window holds nothing - a number for a period that had none is an invented one.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

const brand = () => headers(seed.ownerToken, seed.brandId);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
  // The seed ships reviewed coverages on this brand's campaigns, and the first case is about an empty window. They
  // are removed here rather than filtered in the read: the figure is the brand's whole queue, not a subset of it.
  const ours = await ctx.db
    .select({ invitationId: schema.invitations.id })
    .from(schema.invitations)
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
    .where(eq(schema.campaigns.brandId, seed.brandId));
  for (const row of ours) await ctx.db.delete(schema.coverages).where(eq(schema.coverages.invitationId, row.invitationId));
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);

/** A coverage on this brand's own invitation, submitted `submitted` hours ago and reviewed `reviewed` hours ago. */
async function coverage(submittedHours: number, reviewedHours: number | null) {
  const [row] = await ctx.db
    .select({ invitationId: schema.invitations.id })
    .from(schema.invitations)
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
    .where(eq(schema.campaigns.brandId, seed.brandId))
    .limit(1);
  expect(row, 'the seed left no invitation on this brand').toBeDefined();
  const [created] = await ctx.db
    .insert(schema.coverages)
    .values({
      invitationId: row!.invitationId,
      platform: 'INSTAGRAM',
      format: 'POST',
      deliverableKey: `dur-${Math.random().toString(36).slice(2, 8)}`,
      url: 'https://www.instagram.com/p/duration/',
      status: reviewedHours === null ? 'PENDING' : 'APPROVED',
      createdAt: hoursAgo(submittedHours),
      reviewedAt: reviewedHours === null ? null : hoursAgo(reviewedHours),
    } as never)
    .returning({ id: schema.coverages.id });
  return created!.id;
}

const read = () => request(ctx.http()).get('/v1/brand/coverages/search').set(brand());

describe('the average review duration', () => {
  it('answers null with a zero count when nothing was reviewed in the window', async () => {
    const res = await read();
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    expect(res.body.reviewDuration).toEqual({ windowDays: 30, reviewed: 0, averageHours: null });
  });

  it('averages the rows reviewed in the window, by review time and not by submission', async () => {
    // Two rows reviewed today: one submitted two hours ago (2h), one submitted fifty hours ago (50h). Their mean is
    // 26h. A third row submitted an hour ago and not reviewed is not counted at all.
    await coverage(2, 0);
    await coverage(50, 0);
    await coverage(1, null);
    const res = await read();
    expect(res.status).toBe(200);
    expect(res.body.reviewDuration).toMatchObject({ windowDays: 30, reviewed: 2 });
    expect(res.body.reviewDuration.averageHours).toBeCloseTo(26, 1);
  });

  it('leaves out a review that happened before the window, even if it was submitted inside it', async () => {
    // Reviewed 40 days ago: outside the 30-day window, so the figure does not move.
    await coverage(41 * 24, 40 * 24);
    const res = await read();
    expect(res.body.reviewDuration.reviewed).toBe(2);
    expect(res.body.reviewDuration.averageHours).toBeCloseTo(26, 1);
  });
});
