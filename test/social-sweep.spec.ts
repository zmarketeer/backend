import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { createSeededTestApp, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { AccountCollectorService } from '../src/modules/social/account-collector.service.js';
import { AdapterOrchestrator } from '../src/modules/social/orchestrator.js';
import { PlatformRegistry } from '../src/modules/social/registry.js';
import { ScrapingPoolsService } from '../src/modules/social/scraping-pools.service.js';
import { ScrapingKeyPool } from '../src/modules/social/key-pool.js';
import { SocialSpendService } from '../src/modules/social/spend.service.js';
import { SocialSweepService } from '../src/modules/social/sweep.service.js';
import type { AdapterCapabilities, PlatformAdapter, PullResult, SocialPlatform } from '../src/modules/social/platform.js';
import { todayInOperatingZone } from '../src/common/local-day.js';

/**
 * The sweep, end to end, with a platform nothing in src/ has heard of.
 *
 * That is the property the collectors exist for: a new platform is an adapter and a registry entry, so
 * the sweep here serves a platform that no sweep file names, writes its numbers into the rows the chart
 * reads, and leaves a failing grant as a named failure rather than a hole.
 */
let ctx: TestCtx;
let accountId: string;

/** A platform registered only by this test. */
class SweepStub implements PlatformAdapter {
  readonly platform = 'TIKTOK' as SocialPlatform;
  readonly strategy = 'sweep-stub';
  readonly priority = 10;
  readonly capabilities: AdapterCapabilities = {
    accountMetrics: true,
    postMetrics: false,
    postMetricFields: [],
    oauth: true,
  };
  constructor(private readonly mode: 'ok' | 'rate-limited' | 'no-followers') {}
  isConfigured() {
    return true;
  }
  authorizeUrl() {
    return 'https://example.test/authorize';
  }
  async exchangeCode(): Promise<PullResult<{ grant: never }>> {
    throw new Error('not used');
  }
  async refresh(): Promise<PullResult<{ grant: never }>> {
    throw new Error('not used');
  }
  async fetchAccountMetrics(): Promise<PullResult<{ reading: { followers: number | null; avatarUrl: string | null; avgViews: number | null; avgLikes: number | null; avgComments: number | null } }>> {
    if (this.mode === 'rate-limited') {
      return { ok: false, code: 'RATE_LIMITED', detail: 'the platform said slow down', retryable: true };
    }
    if (this.mode === 'no-followers') {
      return {
        ok: true,
        reading: { followers: null, avatarUrl: null, avgViews: null, avgLikes: null, avgComments: null },
        provenance: { strategy: 'sweep-stub', fetchedAt: new Date('2026-12-14T08:00:00.000Z'), raw: { note: 'the profile answered without a follower count' } },
      };
    }
    return {
      ok: true,
      reading: { followers: 12345, avatarUrl: 'https://cdn.example.test/a.jpg', avgViews: 900, avgLikes: 40, avgComments: 3 },
      provenance: { strategy: 'sweep-stub', fetchedAt: new Date('2026-12-14T08:00:00.000Z'), raw: { followersCount: 12345, profilePicUrl: 'https://cdn.example.test/a.jpg' } },
    };
  }
  async fetchPostMetrics(): Promise<PullResult<{ reading: never }>> {
    throw new Error('not used');
  }
  parsePostUrl() {
    return null;
  }
}

const sweep = (adapters: PlatformAdapter[]) => {
  const registry = new PlatformRegistry(adapters);
  // Nothing in this spec is metered, so the ceiling is never consulted: these stubs answer under their
  // own grant the way a platform's own API does. The budget has its own spec, with a provider that bills.
  const spend = new SocialSpendService(ctx.db, new ScrapingPoolsService(ctx.db, new ScrapingKeyPool(ctx.db, [])), 'apify', {
    monthlyCapUsd: null,
    resultPriceUsd: null,
    maxResultsPerCall: 1,
  });
  return new SocialSweepService(ctx.db, new AccountCollectorService(new AdapterOrchestrator(registry), registry), spend);
};

/**
 * Each run advances the clock past the fifteen-day cadence, so a test that reads the same account again
 * is testing the read rather than the clock. The cadence itself has its own spec.
 *
 * The clock starts on the newest day the seed wrote, not on a literal date. It used to be
 * `2026-12-14T08:00:00.000Z`, which pinned the sweep's "today" to 30 December 2026 while the seed's
 * fifteen days of history ended on the real current day: the two agreed for exactly one calendar day and
 * disagreed from then on, so the assertion below read the seed's row instead of the sweep's and the suite
 * went red on every run after 30 December 2026. A fixture that depends on what day it is run is a fixture
 * that fails on a schedule nobody chose.
 */
let clock: Date;
/** The day the sweep was asked to write, so the assertion can check the row landed on that day. */
let lastDay: string;
const runSweep = (adapters: PlatformAdapter[]) => {
  clock = new Date(clock.getTime() + 16 * 24 * 3600_000);
  lastDay = todayInOperatingZone(clock);
  return sweep(adapters).run(clock);
};

beforeAll(async () => {
  ({ ctx: ctx } = await createSeededTestApp());
  // The day the seeded history ends, read from the seed rather than assumed. The sweep's clock is one
  // fifteen-day cadence past it, which is what `runSweep` advances.
  const newest = (await ctx.db.execute(sql`select max(day)::text as day from metric_snapshots`)) as unknown as {
    rows: { day: string }[];
  };
  // 22:30Z is deliberate: it is inside the two hours when the operating day is one ahead of the UTC day, which
  // is the only window where the two answers differ. A clock at 08:00Z would pass whichever day the sweep chose.
  clock = new Date(`${newest.rows[0]!.day}T22:30:00.000Z`);
  const [account] = await ctx.db.select().from(schema.influencerAccounts).limit(1);
  accountId = account!.id;
  await ctx.db.insert(schema.socialGrants).values({
    accountId,
    platform: account!.platform,
    externalAccountId: 'ext-1',
    accessToken: 'token',
    scopes: [],
  });
}, 120000);

afterAll(async () => {
  await ctx.close();
});

describe('the social sweep', () => {
  it('writes the reading into the day row and the account, for a platform it was never told about', async () => {
    // The grant's platform is whatever the seeded account is; the stub claims TikTok, so register it for
    // the account's platform by renaming the grant is not possible, which is the point: the sweep reads
    // the grant's platform from the row, and the registry decides who serves it.
    const [grant] = await ctx.db.select().from(schema.socialGrants).where(eq(schema.socialGrants.accountId, accountId));
    const stub = new SweepStub('ok');
    Object.defineProperty(stub, 'platform', { value: grant!.platform });
    const result = await runSweep([stub]);
    expect(result.read).toBeGreaterThanOrEqual(1);
    expect(result.written).toBeGreaterThanOrEqual(1);

    const { rows } = (await ctx.db.execute(sql`
      select day::text as day, followers, avg_views as "avgViews" from metric_snapshots where account_id = ${accountId}::uuid order by day desc limit 1
    `)) as unknown as { rows: { day: string; followers: number; avgViews: number }[] };
    const row = rows[0]!;
    // The row has to be the one this run was asked to write. Without this the assertion below passed while
    // the sweep could have keyed the snapshot on any day at all, because the clock is sixteen days past the
    // seeded history and the newest row was the sweep's either way. That is how a wrong day key stayed green.
    expect(row.day).toBe(lastDay);
    expect(row.followers).toBe(12345);
    expect(row.avgViews).toBe(900);

    const [account] = await ctx.db.select().from(schema.influencerAccounts).where(eq(schema.influencerAccounts.id, accountId));
    expect(account.followers).toBe(12345);
    expect(account.avatarUrl).toBe('https://cdn.example.test/a.jpg');

    // The pull is on the record with the provider's own item, so the number on the card can be traced
    // back to the answer that produced it.
    const logged = (await ctx.db.execute(sql`
      select strategy, ok, fetched_at as "fetchedAt", raw from social_fetch_log
      where account_id = ${accountId}::uuid order by created_at desc limit 1
    `)) as unknown as { rows: { strategy: string; ok: boolean; fetchedAt: string; raw: { followersCount: number } }[] };
    expect(logged.rows[0]!.ok).toBe(true);
    expect(logged.rows[0]!.strategy).toBe('sweep-stub');
    expect(logged.rows[0]!.raw).toMatchObject({ followersCount: 12345 });
  });

  it('stores no count rather than a zero when the platform answered without one', async () => {
    const [grant] = await ctx.db.select().from(schema.socialGrants).where(eq(schema.socialGrants.accountId, accountId));
    const stub = new SweepStub('no-followers');
    Object.defineProperty(stub, 'platform', { value: grant!.platform });
    const result = await runSweep([stub]);
    expect(result.written).toBeGreaterThanOrEqual(1);

    const { rows } = (await ctx.db.execute(sql`
      select followers from metric_snapshots where account_id = ${accountId}::uuid order by day desc limit 1
    `)) as unknown as { rows: { followers: number | null }[] };
    // Null, not 0: the platform published no count, and 0 is a number somebody would believe.
    expect(rows[0]!.followers).toBeNull();
  });

  it('records a refusal by name and does not fail the sweep', async () => {
    const [grant] = await ctx.db.select().from(schema.socialGrants).where(eq(schema.socialGrants.accountId, accountId));
    const stub = new SweepStub('rate-limited');
    Object.defineProperty(stub, 'platform', { value: grant!.platform });
    const result = await runSweep([stub]);
    expect(result.written).toBe(0);
    expect(result.failed.length).toBeGreaterThanOrEqual(1);
    expect(result.failed[0]!.code).toBe('RATE_LIMITED');

    // A refusal is a recorded failure with its reason, not an absence somebody reads as zero later.
    const logged = (await ctx.db.execute(sql`
      select ok, failure_code as "failureCode" from social_fetch_log
      where account_id = ${accountId}::uuid order by created_at desc limit 1
    `)) as unknown as { rows: { ok: boolean; failureCode: string }[] };
    expect(logged.rows[0]!.ok).toBe(false);
    expect(logged.rows[0]!.failureCode).toBe('RATE_LIMITED');
  });

  it('names a platform with a grant and no adapter instead of throwing', async () => {
    const result = await runSweep([]);
    expect(result.read).toBeGreaterThanOrEqual(1);
    expect(result.failed.every((failure) => failure.code === 'UNSUPPORTED')).toBe(true);
  });
});
