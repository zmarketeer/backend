import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import type { Platform } from '../src/modules/social/capabilities.js';
import { schema } from '../src/db/db.js';
import { syncCoverageMetrics } from '../src/worker/handlers.js';

/**
 * WORK.md item 19: the queue that reads a post's counters, on item 22's taper.
 *
 * The cases that matter are the ones about what a row says when the reading does not happen: a failed read is a
 * note and stays due, a post with no link is skipped rather than failed, and a counter is never written as zero
 * for a read that never happened - zero views is a fact and "we could not read it" is a different one.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let invitationId: string;

const DAY = 24 * 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 6);
  const [campaign] = await ctx.db
    .update(schema.campaigns)
    .set({ status: 'ACTIVE' })
    .where(eq(schema.campaigns.brandId, seed.brandId))
    .returning();
  // The seed already invited her to this campaign, and the pair is unique: take that row rather than fight the
  // constraint. A coverage only needs an invitation to hang off.
  const [existing] = await ctx.db
    .select()
    .from(schema.invitations)
    .where(and(eq(schema.invitations.campaignId, campaign.id), eq(schema.invitations.influencerId, seed.influencerProfileId)));
  invitationId = existing?.id ?? (
    await ctx.db
      .insert(schema.invitations)
      .values({ campaignId: campaign.id, influencerId: seed.influencerProfileId, status: 'COMPLETED', offerNet: 5000 })
      .returning()
  )[0].id;
  // The account row is what tells the provider whose post this is. The seed does not give this particular person
  // an Instagram account, so the fixture writes one rather than borrowing another person's.
  const [existingAccount] = await ctx.db
    .select({ id: schema.influencerAccounts.id })
    .from(schema.influencerAccounts)
    .where(and(eq(schema.influencerAccounts.influencerId, seed.influencerProfileId), eq(schema.influencerAccounts.platform, 'INSTAGRAM')));
  if (!existingAccount) {
    await ctx.db
      .insert(schema.influencerAccounts)
      .values({ influencerId: seed.influencerProfileId, platform: 'INSTAGRAM', handle: 'sync-fixture', followers: 1000 });
  }
}, 240_000);

afterAll(async () => {
  await ctx.close();
});

let seq = 0;
async function coverage(input: { url?: string | null; ageMs: number; metricsReadAt?: Date | null; status?: 'PENDING' | 'APPROVED' }) {
  const [row] = await ctx.db
    .insert(schema.coverages)
    .values({
      invitationId,
      platform: 'INSTAGRAM',
      format: 'POST',
      // A distinct key per row: the publish gate counts deliverables by key, so two rows sharing one would be
      // the same piece of work submitted twice.
      deliverableKey: `IG:POST:sync-${seq++}`,
      url: input.url === undefined ? 'https://www.instagram.com/p/sync/' : input.url,
      status: input.status ?? 'APPROVED',
      createdAt: ago(input.ageMs),
      metricsReadAt: input.metricsReadAt ?? null,
    })
    .returning();
  return row;
}

const reading = (values: { views: number | null; likes: number | null; comments: number | null }) => async (platform: Platform, readHandle: string, postUrl: string) => ({
  ok: true as const,
  servedBy: 'fake',
  attempts: [],
  value: { platform, postUrl, handle: readHandle, ...values, shares: null, saves: null, fetchedAt: new Date() },
});

describe('the coverage sync', () => {
  it('writes the counters a young post answered, and stamps when it read them', async () => {
    const row = await coverage({ ageMs: 60 * 60 * 1000 });
    const summary = await syncCoverageMetrics(ctx.db, reading({ views: 1200, likes: 90, comments: 7 }));
    expect(summary.written).toBeGreaterThan(0);

    const [after] = await ctx.db.select().from(schema.coverages).where(eq(schema.coverages.id, row.id));
    expect(after.views).toBe(1200);
    expect(after.likes).toBe(90);
    expect(after.comments).toBe(7);
    expect(after.metricsReadAt).not.toBeNull();
    expect(after.metricsNote).toBeNull();
  });

  it('leaves a post alone while the taper says it is not due', async () => {
    // Read twenty minutes ago, and an hour old: the first-day band is four hours.
    const row = await coverage({ ageMs: 60 * 60 * 1000, metricsReadAt: ago(20 * 60 * 1000) });
    const summary = await syncCoverageMetrics(ctx.db, async () => {
      throw new Error('a post inside its interval was read again');
    });
    expect(summary.skipped).toBeGreaterThan(0);
    const [after] = await ctx.db.select().from(schema.coverages).where(eq(schema.coverages.id, row.id));
    expect(after.views).toBeNull();
  });

  it('writes a note and no counters when the read fails, and leaves the row due', async () => {
    const row = await coverage({ ageMs: 2 * 60 * 60 * 1000 });
    const summary = await syncCoverageMetrics(ctx.db, async (platform) => ({
      ok: false as const,
      attempts: [{ strategy: 'fake', platform, refusal: { type: 'TRANSIENT', reason: 'upstream 503' } }],
      refusal: { type: 'TRANSIENT', reason: 'upstream 503' },
    }));
    expect(summary.failed.length).toBeGreaterThan(0);

    const [after] = await ctx.db.select().from(schema.coverages).where(eq(schema.coverages.id, row.id));
    expect(after.views).toBeNull();
    expect(after.metricsReadAt).toBeNull();
    expect(after.metricsNote).toBe('TRANSIENT: upstream 503');
  });

  it('skips a coverage with no link instead of failing it, and one past day 30 for good', async () => {
    const noLink = await coverage({ url: null, ageMs: 60 * 60 * 1000 });
    const old = await coverage({ ageMs: 31 * DAY, url: 'https://www.instagram.com/p/too-old/' });
    const asked: string[] = [];
    const summary = await syncCoverageMetrics(ctx.db, async (platform, readHandle, postUrl) => {
      asked.push(postUrl);
      return { ok: true as const, servedBy: 'fake', attempts: [], value: { platform, postUrl, handle: readHandle, views: 5, likes: 1, comments: 0, shares: null, saves: null, fetchedAt: new Date() } };
    });
    // Neither row was asked about: one has nothing to read, the other is past the last band.
    expect(asked).not.toContain('https://www.instagram.com/p/too-old/');
    expect(summary.withoutLink).toBeGreaterThan(0);
    const [afterOld] = await ctx.db.select().from(schema.coverages).where(eq(schema.coverages.id, old.id));
    expect(afterOld.metricsReadAt).toBeNull();
    expect(afterOld.views).toBeNull();
    const [afterNoLink] = await ctx.db.select().from(schema.coverages).where(eq(schema.coverages.id, noLink.id));
    expect(afterNoLink.metricsReadAt).toBeNull();
    expect(afterNoLink.metricsNote).toBeNull();
  });
});

describe('the day the counters land on', () => {
  it('writes one row per coverage per day, and a second read the same day replaces it', async () => {
    const row = await coverage({ ageMs: 2 * 60 * 60 * 1000, url: 'https://www.instagram.com/p/daily/' });
    const readingNow = (views: number) => async (platform: Platform, readHandle: string, postUrl: string) => ({
      ok: true as const,
      servedBy: 'fake',
      attempts: [],
      value: { platform, postUrl, handle: readHandle, views, likes: 1, comments: 0, shares: null, saves: null, fetchedAt: new Date() },
    });
    await syncCoverageMetrics(ctx.db, readingNow(100));
    // The first-day band is four hours: move the last read back so the second one is due rather than skipped.
    await ctx.db
      .update(schema.coverages)
      .set({ metricsReadAt: ago(5 * 60 * 60 * 1000) })
      .where(eq(schema.coverages.id, row.id));
    await syncCoverageMetrics(ctx.db, readingNow(140));
    const rows = await ctx.db
      .select()
      .from(schema.coverageDailyMetrics)
      .where(eq(schema.coverageDailyMetrics.coverageId, row.id));
    // One row, the later reading: the day's number is the last thing read about that day.
    expect(rows).toHaveLength(1);
    expect(rows[0].views).toBe(140);
  });

  it('writes nothing for a day it could not read', async () => {
    const row = await coverage({ ageMs: 60 * 60 * 1000, url: 'https://www.instagram.com/p/daily-fail/' });
    await syncCoverageMetrics(ctx.db, async (platform) => ({
      ok: false as const,
      attempts: [{ strategy: 'fake', platform, refusal: { type: 'TRANSIENT', reason: 'upstream 503' } }],
      refusal: { type: 'TRANSIENT', reason: 'upstream 503' },
    }));
    const rows = await ctx.db
      .select()
      .from(schema.coverageDailyMetrics)
      .where(eq(schema.coverageDailyMetrics.coverageId, row.id));
    // A day with no reading has no row, which is how the series says "nothing here" instead of drawing a zero.
    expect(rows).toHaveLength(0);
  });
});
