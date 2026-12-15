import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestApp, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { ScrapingKeyPool } from '../src/modules/social/key-pool.js';
import { ScrapingPoolsService } from '../src/modules/social/scraping-pools.service.js';
import { sealScrapingSecret } from '../src/modules/social/scraping-secret.js';

/**
 * The pools, held to the behaviour the collectors depend on.
 *
 * These use the real tables rather than a fake, because the properties worth pinning are about rows: an
 * account in two pools is rested for both, a pool with nothing in it fails instead of reaching into the
 * next one, and the account an answer came from is the least recently used one rather than the first row
 * a query happened to return.
 */
let ctx: TestCtx;
let pools: ScrapingPoolsService;

const NOW = new Date('2026-12-15T18:00:00.000Z');

beforeAll(async () => {
  // The sealing key is a test secret, set here rather than assumed: the whole point of the design is that
  // a missing key is a state the screens show, so the tests have to state which side of it they run on.
  process.env.PROVIDER_CREDENTIAL_KEY = 'test-provider-credential-key-that-is-long-enough';
  ctx = await createTestApp();
  pools = new ScrapingPoolsService(ctx.db, new ScrapingKeyPool(ctx.db));
});

afterAll(async () => {
  await ctx.close();
  delete process.env.PROVIDER_CREDENTIAL_KEY;
});

async function account(provider: string, label: string, ceilings: { hourly?: number | null; monthly?: number | null } = {}) {
  const [row] = await ctx.db
    .insert(schema.scrapingAccounts)
    .values({
      provider,
      label,
      secretSealed: sealScrapingSecret(`secret-${label}`),
      hourlyCallCeiling: ceilings.hourly ?? 100,
      monthlyCallCeiling: ceilings.monthly ?? 1000,
    })
    .returning({ id: schema.scrapingAccounts.id });
  return row.id;
}

async function pool(name: string, provider: string, maxActiveAccounts: number | null = null) {
  const [row] = await ctx.db
    .insert(schema.scrapingPools)
    .values({ name, provider, maxActiveAccounts })
    .returning({ id: schema.scrapingPools.id });
  return row.id;
}

async function member(poolId: string, accountId: string, priority = 100) {
  await ctx.db.insert(schema.scrapingPoolAccounts).values({ poolId, accountId, priority });
}

async function job(name: string, poolNames: string[]) {
  await ctx.db.insert(schema.scrapingJobs).values({ name, pools: poolNames });
}

describe('a job over its pools', () => {
  it('answers from its own pool, and the lease says which pool and which account', async () => {
    const a = await account('apify', 'a1');
    const p = await pool('instagram-profile', 'apify');
    await member(p, a);
    await job('instagram-profile', ['instagram-profile']);
    const result = await pools.acquire('instagram-profile', NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.lease.pool).toBe('instagram-profile');
    expect(result.lease.accountId).toBe(a);
    expect(result.lease.secret).toBe('secret-a1');
  });

  it('uses the least recently used account, so several accounts are actually several', async () => {
    const first = await account('apify', 'lru-1');
    const second = await account('apify', 'lru-2');
    const p = await pool('lru-pool', 'apify');
    await member(p, first);
    await member(p, second);
    await job('lru-job', ['lru-pool']);
    const one = await pools.acquire('lru-job', NOW);
    const two = await pools.acquire('lru-job', NOW);
    expect(one.ok && two.ok).toBe(true);
    if (!one.ok || !two.ok) return;
    expect([one.lease.accountId, two.lease.accountId].sort()).toEqual([first, second].sort());
  });

  it('does not borrow: a pool with no account fails and names itself, even when another pool could answer', async () => {
    const idle = await account('apify', 'borrow-idle');
    const other = await pool('post-engagement', 'apify');
    await member(other, idle);
    await job('post-engagement', ['post-engagement']);
    await pool('empty-pool', 'apify');
    await job('empty-job', ['empty-pool']);
    const result = await pools.acquire('empty-job', NOW);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.detail).toBe('No account available: empty-pool has no enabled account');
    expect(result.attempts).toEqual([{ pool: 'empty-pool', code: 'NO_ACCOUNT', detail: 'empty-pool has no enabled account' }]);
  });

  it('fails over to the next pool in the order the job names, and reports both reasons when neither answers', async () => {
    const resting = await account('apify', 'failover-1');
    const spare = await account('rapidapi', 'failover-2');
    const firstPool = await pool('apify-first', 'apify');
    const secondPool = await pool('rapidapi-second', 'rapidapi');
    await member(firstPool, resting);
    await member(secondPool, spare);
    await job('failover-job', ['apify-first', 'rapidapi-second']);
    // The first pool's only account is rested by the provider itself.
    await pools.reportRateLimited(resting, 3600, 'apify answered 429', NOW);
    const result = await pools.acquire('failover-job', NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.lease.pool).toBe('rapidapi-second');
    expect(result.lease.accountId).toBe(spare);

    // Now both are unavailable, and the failure names each pool with its own reason.
    await pools.reportRateLimited(spare, 3600, 'rapidapi answered 429', NOW);
    const both = await pools.acquire('failover-job', NOW);
    expect(both.ok).toBe(false);
    if (both.ok) return;
    expect(both.attempts.map((attempt) => attempt.pool)).toEqual(['apify-first', 'rapidapi-second']);
    expect(both.detail).toContain('apify-first is resting after a refusal');
    expect(both.detail).toContain('rapidapi-second is resting after a refusal');
  });

  it('rests an account for every pool it serves, because the provider refused the account and not the job', async () => {
    const shared = await account('apify', 'shared-account');
    const one = await pool('shared-one', 'apify');
    const two = await pool('shared-two', 'apify');
    await member(one, shared);
    await member(two, shared);
    await job('shared-job-one', ['shared-one']);
    await job('shared-job-two', ['shared-two']);
    await pools.reportAuthRejected(shared, 'apify answered 401', NOW);
    for (const name of ['shared-job-one', 'shared-job-two']) {
      const result = await pools.acquire(name, NOW);
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.attempts[0]?.code).toBe('ALL_RESTING');
    }
  });

  it('skips a disabled account and honours how many may rotate at once', async () => {
    const off = await account('apify', 'disabled-account');
    const on = await account('apify', 'enabled-account');
    const p = await pool('cap-pool', 'apify', 1);
    await member(p, off);
    await member(p, on);
    await ctx.db.update(schema.scrapingAccounts).set({ enabled: false }).where(eq(schema.scrapingAccounts.id, off));
    await job('cap-job', ['cap-pool']);
    // One account may rotate at once, so however many calls are made the disabled one is never chosen and
    // the enabled one answers them all. The cap limits how many accounts rotate, not how many calls.
    for (let call = 0; call < 3; call += 1) {
      const result = await pools.acquire('cap-job', NOW);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.lease.accountId).toBe(on);
    }
  });

  it('says the credentials cannot be opened when the sealing key is missing', async () => {
    const a = await account('apify', 'unreadable');
    const p = await pool('unreadable-pool', 'apify');
    await member(p, a);
    await job('unreadable-job', ['unreadable-pool']);
    const key = process.env.PROVIDER_CREDENTIAL_KEY;
    delete process.env.PROVIDER_CREDENTIAL_KEY;
    try {
      const result = await pools.acquire('unreadable-job', NOW);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.attempts[0]?.code).toBe('CREDENTIAL_UNREADABLE');
      // The one-line detail names the pool and the reason; the specific configuration is in the attempt.
      expect(result.detail).toBe('No account available: unreadable-pool cannot open its credentials');
      expect(result.attempts[0]?.detail).toContain('PROVIDER_CREDENTIAL_KEY');
    } finally {
      process.env.PROVIDER_CREDENTIAL_KEY = key;
    }
  });
});
