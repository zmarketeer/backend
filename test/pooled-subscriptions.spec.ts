import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { createTestApp, type TestCtx } from './helpers.js';
import { ScrapingKeyPool, hourWindow, monthWindow, type PoolKey } from '../src/modules/social/key-pool.js';
import { parseProviderLimits, spentFromLimits } from '../src/modules/social/provider-headers.js';

/**
 * The pool under the conditions it exists for.
 *
 * The first case is the two-worker case, and it is first on purpose: a pool that answers one request
 * correctly is a function call, and a pool that answers two requests correctly is the thing that makes a
 * free tier usable. Everything after it is about what happens to a reservation once the call is over -
 * because reserving before the call is only safe if a known failure can give the reservation back.
 */
let ctx: TestCtx;

const NOW = new Date('2026-12-18T16:25:00.000Z');

const account = (hourlyLimit: number | null, monthlyLimit: number | null): PoolKey => ({
  id: randomUUID(),
  provider: 'RAPIDAPI',
  secret: `secret-${randomUUID()}`,
  hourlyLimit,
  monthlyLimit,
});

const pool = (keys: PoolKey[]) => new ScrapingKeyPool(ctx.db, keys);

async function used(keyId: string, now = NOW, window: 'hour' | 'month' = 'month'): Promise<number> {
  const start = window === 'hour' ? hourWindow(now) : monthWindow(now);
  const { rows } = (await ctx.db.execute(
    sql`select used from social_key_usage where key_id = ${keyId} and "window" = ${window} and window_start = ${start}`,
  )) as unknown as { rows: { used: number }[] };
  return rows[0]?.used ?? 0;
}

beforeAll(async () => {
  ctx = await createTestApp();
});

afterAll(async () => {
  await ctx.close();
});

describe('two workers and one unit of quota', () => {
  it('does not let both spend the last request of a subscription', async () => {
    // One subscription, one request left in its month.
    const only = account(100, 1);
    const keys = pool([only]);

    const [first, second] = await Promise.all([keys.acquire('RAPIDAPI', NOW), keys.acquire('RAPIDAPI', NOW)]);
    const won = [first, second].filter((result) => result.ok);
    expect(won).toHaveLength(1);

    const lost = first.ok ? second : first;
    expect(lost.ok).toBe(false);
    if (!lost.ok) expect(lost.code).toBe('NO_KEY_AVAILABLE');

    // The counter says one, not two: the reservation is what stops the double spend, not the caller.
    expect(await used(only.id)).toBe(1);
  });

  it('sends the second worker to a different subscription instead of blocking or over-spending', async () => {
    // The subscription with one request left is the one an LRU order reaches first, so it is the one the
    // first worker takes. The second must land somewhere else rather than spending the same last unit.
    const nearlySpent = { ...account(100, 1), lastUsedAt: null };
    const roomy = { ...account(100, 100), lastUsedAt: new Date(NOW.getTime() - 60_000) };
    const keys = pool([nearlySpent, roomy]);

    const [first, second] = await Promise.all([keys.acquire('RAPIDAPI', NOW), keys.acquire('RAPIDAPI', NOW)]);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    const ids = [first.key.id, second.key.id].sort();
    expect(ids).toEqual([nearlySpent.id, roomy.id].sort());
    expect(await used(nearlySpent.id)).toBe(1);
    expect(await used(roomy.id)).toBe(1);
  });
});

describe('settling a reserved call', () => {
  it('gives the request back when the provider certainly did not count it', async () => {
    const only = account(100, 10);
    const keys = pool([only]);
    const lease = await keys.acquire('RAPIDAPI', NOW);
    expect(lease.ok).toBe(true);
    expect(await used(only.id)).toBe(1);

    // A 5xx before any body: the provider answered nothing, so it counted nothing.
    const settled = await keys.settle(only.id, { kind: 'unspent', code: 'PROVIDER_5XX' }, NOW);
    expect(settled.released).toBe(true);
    expect(await used(only.id)).toBe(0);
  });

  it('keeps the request when nobody can know whether it was counted', async () => {
    const only = account(100, 10);
    const keys = pool([only]);
    expect((await keys.acquire('RAPIDAPI', NOW)).ok).toBe(true);

    // The connection dropped after the request was sent. The provider may have counted it.
    const settled = await keys.settle(only.id, { kind: 'unknown', code: 'ECONNRESET' }, NOW);
    expect(settled.released).toBe(false);
    expect(await used(only.id)).toBe(1);
  });

  it('never releases below zero when a release arrives without a reservation', async () => {
    const only = account(100, 10);
    const keys = pool([only]);
    expect(await keys.release(only.id, NOW)).toBe(false);
    expect(await used(only.id)).toBe(0);
  });

  it('takes the provider numbers over its own count, and records the difference', async () => {
    const only = account(100, 20);
    const keys = pool([only]);
    expect((await keys.acquire('RAPIDAPI', NOW)).ok).toBe(true);
    expect(await used(only.id)).toBe(1);

    // The live call returned limit 20, remaining 18. Two requests are gone from the provider's side even
    // though this pool has made one, so the provider wins.
    const limits = parseProviderLimits(
      { 'x-ratelimit-requests-limit': '20', 'x-ratelimit-requests-remaining': '18', 'x-ratelimit-requests-reset': '2676772' },
      NOW,
    );
    const settled = await keys.settle(only.id, { kind: 'consumed', limits }, NOW);
    expect(settled.corrected).toBe(true);
    expect(settled.storedUsed).toBe(1);
    expect(settled.observedUsed).toBe(2);
    expect(await used(only.id)).toBe(2);
  });

  it('does nothing on half a report', async () => {
    const only = account(100, 20);
    const keys = pool([only]);
    expect((await keys.acquire('RAPIDAPI', NOW)).ok).toBe(true);

    // A limit with no remaining is not a correction, it is a guess with a header's authority.
    const settled = await keys.settle(
      only.id,
      { kind: 'consumed', limits: parseProviderLimits({ 'x-ratelimit-requests-limit': '20' }, NOW) },
      NOW,
    );
    expect(settled.corrected).toBe(false);
    expect(await used(only.id)).toBe(1);
  });
});

describe('reading the provider meter', () => {
  it('reads the numbers a live call actually returned', () => {
    const limits = parseProviderLimits(
      { 'x-ratelimit-requests-limit': '20', 'x-ratelimit-requests-remaining': '18', 'x-ratelimit-requests-reset': '2676772' },
      NOW,
    );
    expect(limits).not.toBeNull();
    if (!limits) return;
    expect(limits.limit).toBe(20);
    expect(limits.remaining).toBe(18);
    expect(spentFromLimits(limits)).toBe(2);
    // The reset is a relative duration on this provider, so it becomes an instant at the response.
    expect(limits.resetAt?.toISOString()).toBe(new Date(NOW.getTime() + 2_676_772_000).toISOString());
  });

  it('says nothing when the provider says nothing', () => {
    expect(parseProviderLimits({}, NOW)).toBeNull();
    expect(parseProviderLimits(null, NOW)).toBeNull();
    expect(spentFromLimits(null)).toBeNull();
  });

  it('reads a Retry-After as seconds or as a date', () => {
    expect(parseProviderLimits({ 'retry-after': '30' }, NOW)?.retryAfterSeconds).toBe(30);
    const asDate = new Date(NOW.getTime() + 45_000).toUTCString();
    expect(parseProviderLimits({ 'retry-after': asDate }, NOW)?.retryAfterSeconds).toBe(45);
  });
});
