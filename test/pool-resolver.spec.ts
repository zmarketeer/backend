import { describe, expect, it } from 'vitest';
import {
  POOL_FAILURE_WORDS,
  describeAttempts,
  resolveAcrossPools,
  type PoolAnswer,
  type PoolFailureCode,
  type PoolLease,
} from '../src/modules/social/pool-resolver.js';

/**
 * The behaviour a job depends on when it names several pools.
 *
 * None of this needs a table: the order, the stopping rule and the account of what was tried are the
 * contract, and they are the part that is expensive to get wrong once a rate limit is in progress. The
 * fake below answers as a pool would, so the assertions are about the resolver's decisions rather than
 * about a database.
 */

const lease = (pool: string): PoolLease => ({ pool, accountId: `account-${pool}`, provider: `provider-${pool}`, secret: `secret-${pool}` });

/** A pool that answers with whatever the test told it to, and remembers that it was asked. */
function fakePool(answers: Record<string, PoolAnswer>) {
  const asked: string[] = [];
  const attempt = async (pool: string): Promise<PoolAnswer> => {
    asked.push(pool);
    return answers[pool] ?? { ok: false, code: 'NO_POOL', detail: `${pool} does not exist` };
  };
  return { attempt, asked };
}

describe('a job naming several pools', () => {
  it('answers from the first pool that can, and never asks the ones after it', async () => {
    const fake = fakePool({
      'instagram-profile': { ok: false, code: 'ALL_RESTING', detail: 'both accounts are resting until 10:40' },
      'instagram-profile-rapidapi': { ok: true, lease: lease('instagram-profile-rapidapi') },
      'instagram-profile-spare': { ok: true, lease: lease('instagram-profile-spare') },
    });
    const result = await resolveAcrossPools(['instagram-profile', 'instagram-profile-rapidapi', 'instagram-profile-spare'], fake.attempt);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.lease.pool).toBe('instagram-profile-rapidapi');
    // The third pool is not consulted: a lease is what the job asked for, and spending another pool's
    // quota after one has already answered would be paying twice for one call.
    expect(fake.asked).toEqual(['instagram-profile', 'instagram-profile-rapidapi']);
  });

  it('reports every pool it tried, with each pool\'s own reason', async () => {
    const fake = fakePool({
      apify: { ok: false, code: 'ALL_RESTING', detail: 'the one account is resting until 10:40' },
      rapidapi: { ok: false, code: 'NO_ACCOUNT', detail: 'no account is attached to this pool' },
    });
    const result = await resolveAcrossPools(['apify', 'rapidapi'], fake.attempt);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('NO_ACCOUNT_AVAILABLE');
    expect(result.attempts).toEqual([
      { pool: 'apify', code: 'ALL_RESTING', detail: 'the one account is resting until 10:40' },
      { pool: 'rapidapi', code: 'NO_ACCOUNT', detail: 'no account is attached to this pool' },
    ]);
    // The sentence names both problems, because fixing only the last one would leave the job failing.
    expect(result.detail).toBe('No account available: apify is resting after a refusal; rapidapi has no enabled account');
  });

  it('fails with a stated reason when no pool was named at all', async () => {
    const fake = fakePool({});
    const result = await resolveAcrossPools([], fake.attempt);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.attempts).toEqual([]);
    expect(result.detail).toBe('No scraping pool was named, so no account could be chosen');
    expect(fake.asked).toEqual([]);
  });

  it('does not borrow from a pool the job did not name', async () => {
    // The pool it named is switched off; another pool would have answered. The job still fails, because
    // a resolver that quietly reaches into a pool nobody asked for is how one rate limit becomes a
    // platform-wide one.
    const fake = fakePool({
      'instagram-profile': { ok: false, code: 'POOL_DISABLED', detail: 'switched off at 09:12' },
      'post-engagement': { ok: true, lease: lease('post-engagement') },
    });
    const result = await resolveAcrossPools(['instagram-profile'], fake.attempt);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.attempts.map((entry) => entry.pool)).toEqual(['instagram-profile']);
    expect(fake.asked).toEqual(['instagram-profile']);
  });

  it('carries a reason for every failure code, so no failure reads as an empty sentence', () => {
    const codes: PoolFailureCode[] = ['NO_POOL', 'POOL_DISABLED', 'NO_ACCOUNT', 'ALL_RESTING', 'ALL_AT_CEILING', 'OVER_POOL_CAP', 'CREDENTIAL_UNREADABLE'];
    for (const code of codes) {
      expect(POOL_FAILURE_WORDS[code]?.length ?? 0).toBeGreaterThan(0);
    }
    const detail = describeAttempts(['a'], codes.map((code) => ({ pool: 'a', code, detail: '' })));
    expect(detail).toContain('a is over its monthly cap');
    expect(detail).not.toContain('undefined');
  });
});
