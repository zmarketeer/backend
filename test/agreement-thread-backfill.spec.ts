import { readFileSync } from 'node:fs';
import { and, eq, inArray } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '../src/db/db.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * The migration that opens the threads agreements already earned.
 *
 * Every invitation that was accepted before the product opened a thread at acceptance still has no
 * thread, and the only way to give those pairs the inbox they were owed is this statement. So it is
 * exercised against real data here rather than trusted: the seed carries completed invitations, and
 * the assertion is that exactly the agreed pairs get a thread, one each, however often it runs.
 */
let ctx: TestCtx;

const AGREED = ['ACCEPTED', 'COMPLETED', 'VISIT_BOOKED', 'CHECKED_IN', 'CONTENT_SUBMITTED', 'PUBLISHED'] as const;
const backfill = () => ctx.db.execute(sql.raw(readFileSync(new URL('../drizzle/0034_brand_influencer_threads.sql', import.meta.url), 'utf8')));

const agreedPairs = () =>
  ctx.db
    .selectDistinct({ brandId: schema.campaigns.brandId, influencerId: schema.invitations.influencerId })
    .from(schema.invitations)
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
    .where(inArray(schema.invitations.status, [...AGREED]));

const threads = () => ctx.db.select().from(schema.conversations).where(eq(schema.conversations.kind, 'BRAND_INFLUENCER'));

beforeAll(async () => {
  ctx = await createTestApp();
  await seededContext(ctx);
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('the threads agreements already earned', () => {
  it('opens one per agreed pair, once, and leaves the rest alone', async () => {
    const pairs = await agreedPairs();
    expect(pairs.length).toBeGreaterThan(0);
    expect(await threads()).toHaveLength(0);

    await backfill();

    const opened = await threads();
    expect(opened).toHaveLength(pairs.length);
    for (const pair of pairs) {
      const match = opened.filter((row) => row.brandId === pair.brandId && row.influencerId === pair.influencerId);
      expect(match).toHaveLength(1);
      // It is attributed to the influencer's own account, because accepting was her act. A seeded
      // profile with no login has none, which is why the column is nullable and not a required field.
      const [her] = await ctx.db
        .select({ userId: schema.influencers.userId })
        .from(schema.influencers)
        .where(eq(schema.influencers.id, pair.influencerId));
      expect(match[0].createdByUserId).toBe(her?.userId ?? null);
    }

    // A pair whose invitation is still waiting for an answer gets nothing: the thread is the agreement,
    // not the invitation.
    const [pending] = await ctx.db
      .select({ brandId: schema.campaigns.brandId, influencerId: schema.invitations.influencerId })
      .from(schema.invitations)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(eq(schema.invitations.status, 'PENDING'))
      .limit(1);
    if (pending) {
      const silent = await ctx.db
        .select()
        .from(schema.conversations)
        .where(
          and(
            eq(schema.conversations.kind, 'BRAND_INFLUENCER'),
            eq(schema.conversations.brandId, pending.brandId),
            eq(schema.conversations.influencerId, pending.influencerId),
          ),
        );
      const agreed = pairs.some((row) => row.brandId === pending.brandId && row.influencerId === pending.influencerId);
      expect(silent.length).toBe(agreed ? 1 : 0);
    }

    // Running it again changes nothing: the unique pair is what makes it safe to re-run.
    await backfill();
    expect(await threads()).toHaveLength(pairs.length);
  }, 60000);
});
