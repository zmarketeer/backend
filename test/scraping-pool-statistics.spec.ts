import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { createTestDb, type TestDb } from './db-fixtures.js';
import { schema } from '../src/db/db.js';
import { ScrapingPoolStatisticsService } from '../src/modules/social/scraping-pool-statistics.service.js';
import { sealScrapingSecret } from '../src/modules/social/scraping-secret.js';

/**
 * The statistics, held to the two rules they exist under.
 *
 * One call belongs to one pool, so a pool's numbers are its own. The account is the only place figures
 * across pools are added, because the account is the unit that spends. Both are read from rows that
 * already exist, so these tests write the rows a collector would write and check the arithmetic rather
 * than a counter.
 */
let ctx: TestDb;
let statistics: ScrapingPoolStatisticsService;
let profilePoolId: string;
let postsPoolId: string;
let accountId: string;

const NOW = new Date('2026-12-15T12:00:00.000Z');

beforeAll(async () => {
  process.env.PROVIDER_CREDENTIAL_KEY = 'test-provider-credential-key-that-is-long-enough';
  ctx = await createTestDb();
  statistics = new ScrapingPoolStatisticsService(ctx.db);

  const [account] = await ctx.db
    .insert(schema.scrapingAccounts)
    .values({ provider: 'apify', label: 'stats-account', secretSealed: sealScrapingSecret('stats-secret'), hourlyCallCeiling: 20, monthlyCallCeiling: 1000 })
    .returning({ id: schema.scrapingAccounts.id });
  accountId = account.id;
  const [profilePool] = await ctx.db.insert(schema.scrapingPools).values({ name: 'stats-profile', provider: 'apify' }).returning({ id: schema.scrapingPools.id });
  const [postsPool] = await ctx.db.insert(schema.scrapingPools).values({ name: 'stats-posts', provider: 'apify' }).returning({ id: schema.scrapingPools.id });
  profilePoolId = profilePool.id;
  postsPoolId = postsPool.id;
  // The same account serves both pools: that is the case the two views must not blur.
  await ctx.db.insert(schema.scrapingPoolAccounts).values([
    { poolId: profilePoolId, accountId },
    { poolId: postsPoolId, accountId },
  ]);

  // Two successful profile reads and one failed, then one successful post read.
  const rows = [
    { pool: 'stats-profile', ok: true, items: 1 },
    { pool: 'stats-profile', ok: true, items: 1 },
    { pool: 'stats-profile', ok: false, items: null, code: 'RATE_LIMITED' },
    { pool: 'stats-posts', ok: true, items: 30 },
  ];
  for (const [index, row] of rows.entries()) {
    await ctx.db.execute(sql`
      insert into social_fetch_log (platform, pool, scraping_account_id, ok, failure_code, items, fetched_at)
      values ('instagram', ${row.pool}, ${accountId}::uuid, ${row.ok}, ${row.code ?? null}, ${row.items}, ${new Date(NOW.getTime() - index * 60 * 60 * 1000)})
    `);
  }
}, 120000);

afterAll(async () => {
  await ctx.close();
  delete process.env.PROVIDER_CREDENTIAL_KEY;
});

describe('pool statistics', () => {
  it('counts only the calls its own pool made, and breaks failures down by the stored code', async () => {
    const profile = await statistics.forPool('stats-profile', NOW);
    expect(profile.calls).toBe(3);
    expect(profile.successes).toBe(2);
    expect(profile.failures).toBe(1);
    expect(profile.items).toBe(2);
    expect(profile.failuresByCode).toEqual([{ code: 'RATE_LIMITED', count: 1 }]);
    expect(profile.lastError?.code).toBe('RATE_LIMITED');
    // The posts pool's call is not in this pool's numbers, even though the same account made it.
    const posts = await statistics.forPool('stats-posts', NOW);
    expect(posts.calls).toBe(1);
    expect(posts.items).toBe(30);
  });

  it('gives seven days, including the days nothing ran', async () => {
    const profile = await statistics.forPool('stats-profile', NOW);
    expect(profile.daily).toHaveLength(7);
    expect(profile.daily[6]?.day).toBe('2026-12-15');
    expect(profile.daily[6]?.calls).toBe(3);
    expect(profile.daily[0]?.calls).toBe(0);
  });

  it('sums the pools in the summary without double counting a call', async () => {
    const summary = await statistics.summary(NOW);
    expect(summary.calls).toBe(4);
    expect(summary.successes).toBe(3);
    expect(summary.failures).toBe(1);
    expect(summary.failuresByCode).toEqual([{ code: 'RATE_LIMITED', count: 1 }]);
  });
});

describe('account statistics', () => {
  it('adds the account\'s pools together, because the account is what spends', async () => {
    const account = await statistics.forAccount(accountId, NOW);
    expect(account.calls).toBe(4);
    expect(account.successes).toBe(3);
    expect(account.failures).toBe(1);
    expect(account.items).toBe(32);
    expect(account.pools).toEqual(['stats-posts', 'stats-profile']);
    // The ceilings are the account's own, and they are what the view exists to show.
    expect(account.hourly.ceiling).toBe(20);
    expect(account.monthly.ceiling).toBe(1000);
    expect(account.hourly.used).toBeGreaterThanOrEqual(0);
  });

  it('refuses an account that does not exist instead of answering with zeros', async () => {
    await expect(statistics.forAccount('00000000-0000-4000-8000-000000000000', NOW)).rejects.toThrow();
  });
});
