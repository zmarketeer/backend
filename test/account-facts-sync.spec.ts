import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { syncProfiles } from '../src/worker/handlers.js';
import { accountFactsOf, factsRead, verificationState } from '../src/modules/influencers/account-facts.js';
import type { NormalizedProfile } from '../src/modules/social/providers/contract.js';

/**
 * WORK.md items 33-34: the read that fills an account's own facts, and the rule that a read saying nothing does not
 * erase what a previous read said.
 *
 * The second half is the one that matters: a provider that stops reporting the badge must not turn a verified account
 * into an unverified one, and a read that carried no follower count must not write zero.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let accountId: string;

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
  const [existing] = await ctx.db
    .select({ id: schema.influencerAccounts.id })
    .from(schema.influencerAccounts)
    .where(
      and(
        eq(schema.influencerAccounts.influencerId, seed.influencerProfileId),
        eq(schema.influencerAccounts.platform, 'INSTAGRAM'),
      ),
    );
  if (existing) {
    accountId = existing.id;
  } else {
    const [row] = await ctx.db
      .insert(schema.influencerAccounts)
      .values({ influencerId: seed.influencerProfileId, platform: 'INSTAGRAM', handle: 'facts-fixture', followers: 500 })
      .returning({ id: schema.influencerAccounts.id });
    accountId = row.id;
  }
  // A day with no reading already, so the sweep treats this account as due.
  await ctx.db.delete(schema.metricSnapshots).where(eq(schema.metricSnapshots.accountId, accountId));
}, 240_000);

afterAll(async () => {
  await ctx.close();
});

const profile = (overrides: Partial<NormalizedProfile> = {}): NormalizedProfile => ({
  platform: 'INSTAGRAM',
  handle: 'facts-fixture',
  displayName: 'Facts Fixture',
  bio: 'قهوة و حاجات',
  avatarUrl: null,
  followers: 900,
  following: 120,
  posts: 34,
  verified: false,
  averageViews: 250,
  fetchedAt: new Date(),
  ...overrides,
});

const reader = (value: NormalizedProfile) => async () => ({ ok: true as const, servedBy: 'mock', attempts: [], value });

describe('the profile read fills the account facts', () => {
  it('writes what the platform said and stamps when it read it', async () => {
    await syncProfiles(ctx.db, reader(profile()));
    const [row] = await ctx.db.select().from(schema.influencerAccounts).where(eq(schema.influencerAccounts.id, accountId));
    expect(row.following).toBe(120);
    expect(row.postsCount).toBe(34);
    expect(row.accountBio).toBe('قهوة و حاجات');
    expect(row.isVerified).toBe(false);
    expect(row.averageViews).toBe(250);
    expect(row.factsReadAt).not.toBeNull();
    // The screen's view of it: the badge was read and came back negative - ours to assert.
    expect(verificationState(row.isVerified)).toBe('NOT_VERIFIED');
  });

  it('does not erase a fact with a read that carries nothing', async () => {
    // The first read stamped today, and the profile cadence is fifteen days: clear the day so this account is due
    // again rather than waiting a fortnight to test the rule.
    await ctx.db.delete(schema.metricSnapshots).where(eq(schema.metricSnapshots.accountId, accountId));
    // The next read reports a follower count and nothing else: no badge, no following, no bio.
    await syncProfiles(
      ctx.db,
      reader(profile({ followers: 950, following: null, posts: null, bio: null, verified: null, averageViews: null })),
    );
    const [row] = await ctx.db.select().from(schema.influencerAccounts).where(eq(schema.influencerAccounts.id, accountId));
    expect(row.followers).toBe(950);
    // The badge stays as the platform last said it: a read that does not mention verification must not unverify her.
    expect(row.isVerified).toBe(false);
    expect(row.following).toBe(120);
    expect(row.accountBio).toBe('قهوة و حاجات');
    expect(factsRead(row ? accountFactsOf(row) : { readAt: null })).toBe(true);
  });

  it('leaves an account nobody has read saying nothing about verification', async () => {
    const [fresh] = await ctx.db
      .insert(schema.influencerAccounts)
      .values({ influencerId: seed.influencerProfileId, platform: 'TIKTOK', handle: 'never-read', followers: 0 })
      .returning();
    const facts = accountFactsOf(fresh);
    expect(facts.isVerified).toBeNull();
    expect(verificationState(facts.isVerified)).toBe('NOT_READ');
    expect(facts.readAt).toBeNull();
    expect(factsRead(facts)).toBe(false);
    // Zero followers is a reading; a null badge is the absence of one. They are not the same kind of null.
    expect(fresh.followers).toBe(0);
    expect(facts.following).toBeNull();
  });
});
