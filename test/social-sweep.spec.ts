import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { AccountCollectorService } from '../src/modules/social/account-collector.service.js';
import { AdapterOrchestrator } from '../src/modules/social/orchestrator.js';
import { PlatformRegistry } from '../src/modules/social/registry.js';
import { SocialSweepService } from '../src/modules/social/sweep.service.js';
import type { AdapterCapabilities, PlatformAdapter, PullResult, SocialPlatform } from '../src/modules/social/platform.js';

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
  constructor(private readonly mode: 'ok' | 'rate-limited') {}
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
  async fetchAccountMetrics(): Promise<PullResult<{ reading: { followers: number; avatarUrl: string | null; avgViews: number | null; avgLikes: number | null; avgComments: number | null } }>> {
    if (this.mode === 'rate-limited') {
      return { ok: false, code: 'RATE_LIMITED', detail: 'the platform said slow down', retryable: true };
    }
    return { ok: true, reading: { followers: 12345, avatarUrl: 'https://cdn.example.test/a.jpg', avgViews: 900, avgLikes: 40, avgComments: 3 } };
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
  return new SocialSweepService(ctx.db, new AccountCollectorService(new AdapterOrchestrator(registry), registry));
};

beforeAll(async () => {
  ctx = await createTestApp();
  await seededContext(ctx);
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
    const result = await sweep([stub]).run();
    expect(result.read).toBeGreaterThanOrEqual(1);
    expect(result.written).toBeGreaterThanOrEqual(1);

    const { rows } = (await ctx.db.execute(sql`
      select followers, avg_views as "avgViews" from metric_snapshots where account_id = ${accountId}::uuid order by day desc limit 1
    `)) as unknown as { rows: { followers: number; avgViews: number }[] };
    const row = rows[0]!;
    expect(row.followers).toBe(12345);
    expect(row.avgViews).toBe(900);

    const [account] = await ctx.db.select().from(schema.influencerAccounts).where(eq(schema.influencerAccounts.id, accountId));
    expect(account.followers).toBe(12345);
    expect(account.avatarUrl).toBe('https://cdn.example.test/a.jpg');
  });

  it('records a refusal by name and does not fail the sweep', async () => {
    const [grant] = await ctx.db.select().from(schema.socialGrants).where(eq(schema.socialGrants.accountId, accountId));
    const stub = new SweepStub('rate-limited');
    Object.defineProperty(stub, 'platform', { value: grant!.platform });
    const result = await sweep([stub]).run();
    expect(result.written).toBe(0);
    expect(result.failed.length).toBeGreaterThanOrEqual(1);
    expect(result.failed[0]!.code).toBe('RATE_LIMITED');
  });

  it('names a platform with a grant and no adapter instead of throwing', async () => {
    const result = await sweep([]).run();
    expect(result.read).toBeGreaterThanOrEqual(1);
    expect(result.failed.every((failure) => failure.code === 'UNSUPPORTED')).toBe(true);
  });
});
