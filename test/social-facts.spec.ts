import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createTestDb, type TestDb } from './db-fixtures.js';
import { SocialFactsService } from '../src/modules/social/social-facts.service.js';
import { DEFAULT_FRESHNESS_SECONDS, type Capability } from '../src/modules/social/capabilities.js';

/**
 * The cache, held to the only property that matters to a paid provider: a fact already known is not bought
 * twice.
 *
 * The second read in each case is the assertion. A cache that stores and returns the same thing proves
 * nothing about quota; a cache that stops the loader from being called is the feature.
 */
let ctx: TestDb;
let facts: SocialFactsService;

/** A handle no other test uses, so these rows are this test's own and nothing else reads them. */
const handle = () => `t-${randomUUID().slice(0, 8)}`;

beforeAll(async () => {
  ctx = await createTestDb();
  facts = new SocialFactsService(ctx.db);
});

afterAll(async () => {
  await ctx.close();
});

describe('reading a fact through the cache', () => {
  it('asks the provider once and answers the second read from Postgres', async () => {
    const who = handle();
    let calls = 0;
    const load = async () => {
      calls += 1;
      return { followers: 289_000_000, media: 2_400 };
    };

    const first = await facts.readThrough('instagram', who, 'PROFILE', load);
    const second = await facts.readThrough('instagram', who, 'PROFILE', load);

    expect(first.source).toBe('provider');
    expect(second.source).toBe('cache');
    expect(calls).toBe(1);
    expect(second.payload).toEqual(first.payload);
  });

  it('treats the same handle written two ways as one fact', async () => {
    const who = handle();
    let calls = 0;
    const load = async () => {
      calls += 1;
      return { followers: 10 };
    };
    await facts.readThrough('instagram', who, 'PROFILE', load);
    // The way a brand writes it, the way the provider writes it, and the way a URL carries it.
    await facts.readThrough('instagram', `@${who.toUpperCase()}`, 'PROFILE', load);
    expect(calls).toBe(1);
  });

  it('keeps capabilities apart, so a profile read does not answer a posts read', async () => {
    const who = handle();
    await facts.put('instagram', who, 'PROFILE', { followers: 5 });
    expect(await facts.get('instagram', who, 'POSTS')).toBeNull();
    expect(await facts.get('instagram', who, 'ENGAGEMENT')).toBeNull();
  });

  it('keeps platforms apart: one handle on two platforms is two accounts', async () => {
    const who = handle();
    await facts.put('instagram', who, 'PROFILE', { followers: 5 });
    expect(await facts.get('youtube', who, 'PROFILE')).toBeNull();
  });
});

describe('freshness', () => {
  it('goes back to the provider when the fact has expired, and keeps the old row until it is replaced', async () => {
    const who = handle();
    const old = new Date('2026-12-01T00:00:00.000Z');
    await facts.put('instagram', who, 'PROFILE', { followers: 1 }, { now: old, freshnessSeconds: 60 });

    // Still there, and readable by a caller that would rather show an old number than none.
    const peeked = await facts.peek<{ followers: number }>('instagram', who, 'PROFILE');
    expect(peeked?.payload.followers).toBe(1);
    expect(peeked?.learnedAt.toISOString()).toBe(old.toISOString());

    // But not fresh, so the loader is asked again.
    let calls = 0;
    // The instant the replacement is written at, passed to the read as well. A pinned write read back at
    // the real clock is a test that expires: the row it just stored goes stale against today's date, the
    // read answers null and the assertion fails at midnight without a line of code changing.
    const now = new Date('2026-12-18T00:00:00.000Z');
    const result = await facts.readThrough(
      'instagram',
      who,
      'PROFILE',
      async () => {
        calls += 1;
        return { followers: 2 };
      },
      { now },
    );
    expect(result.source).toBe('provider');
    expect(calls).toBe(1);
    expect((await facts.get<{ followers: number }>('instagram', who, 'PROFILE', now))?.followers).toBe(2);
  });

  it('leaves the stored fact alone when the provider fails', async () => {
    const who = handle();
    await facts.put('instagram', who, 'PROFILE', { followers: 7 }, { now: new Date('2026-12-01T00:00:00.000Z'), freshnessSeconds: 60 });

    await expect(
      facts.readThrough('instagram', who, 'PROFILE', async () => {
        throw new Error('provider 503');
      }),
    ).rejects.toThrow('provider 503');

    // The failure did not empty the cache: yesterday's number is still there for a caller that wants it.
    expect((await facts.peek<{ followers: number }>('instagram', who, 'PROFILE'))?.payload.followers).toBe(7);
  });

  it('uses the per-capability freshness when the caller does not state one', async () => {
    const who = handle();
    const now = new Date('2026-12-18T09:00:00.000Z');
    const stored = await facts.put('instagram', who, 'POSTS', [], { now });
    expect(stored.expiresAt.getTime() - now.getTime()).toBe(DEFAULT_FRESHNESS_SECONDS.POSTS * 1000);
  });
});

describe('the rows the sweep reads', () => {
  it('lists what has gone stale, so a refresh is one pass and not one handle at a time', async () => {
    const who = handle();
    await facts.put('instagram', who, 'PROFILE', { followers: 1 }, { now: new Date('2026-12-01T00:00:00.000Z'), freshnessSeconds: 60 });
    const stale = await facts.stale(50, new Date('2026-12-18T00:00:00.000Z'));
    expect(stale.some((row) => row.handle === who && row.capability === 'PROFILE')).toBe(true);
  });

  it('forgets a fact when the caller knows the answer is wrong, not merely old', async () => {
    const who = handle();
    const capability: Capability = 'ENGAGEMENT';
    await facts.put('instagram', who, capability, { rate: 0.03 });
    expect(await facts.forget('instagram', who, capability)).toBe(true);
    expect(await facts.get('instagram', who, capability)).toBeNull();
    // A second forget has nothing to remove and says so, rather than reporting work it did not do.
    expect(await facts.forget('instagram', who, capability)).toBe(false);
  });
});
