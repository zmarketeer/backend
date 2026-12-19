import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import type { AdapterCapabilities, PlatformAdapter, PullResult, SocialPlatform } from '../src/modules/social/platform.js';
import { schema } from '../src/db/db.js';
import { AccountCollectorService } from '../src/modules/social/account-collector.service.js';
import { AdapterOrchestrator } from '../src/modules/social/orchestrator.js';
import { PlatformRegistry } from '../src/modules/social/registry.js';
import { ScrapingPoolsService } from '../src/modules/social/scraping-pools.service.js';
import { ScrapingKeyPool } from '../src/modules/social/key-pool.js';
import { SocialSpendService } from '../src/modules/social/spend.service.js';
import { SocialSweepService } from '../src/modules/social/sweep.service.js';

/**
 * A sweep that could not read a platform has to say so.
 *
 * The failure detail was already written to `social_fetch_log`, but nothing printed it: the sweep logged
 * only the runs it stopped early (a blocked budget), and `startQueues` dropped the summary it returned. So
 * a grant the sweep tried and could not read produced the same worker log as a sweep that read everything
 * and found nothing new - no line at all - and the difference lived in a table nobody had a reason to open.
 *
 * These cases assert the log, not the table. A test that only read `social_fetch_log` would have passed
 * before this change and proved nothing about the silence.
 */
let ctx: TestCtx;
let stubForGrantPlatform: UnconfiguredStub;

/** An adapter that serves the platform and says it is not configured: the deployment is missing its key. */
class UnconfiguredStub implements PlatformAdapter {
  platform = 'TIKTOK' as SocialPlatform;
  readonly strategy = 'silence-stub';
  readonly priority = 10;
  readonly capabilities: AdapterCapabilities = { accountMetrics: true, postMetrics: false, postMetricFields: [], oauth: true };
  isConfigured() {
    return false;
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
  async fetchAccountMetrics(): Promise<PullResult<{ reading: never }>> {
    throw new Error('not used');
  }
  async fetchPostMetrics(): Promise<PullResult<{ reading: never }>> {
    throw new Error('not used');
  }
  parsePostUrl() {
    return null;
  }
}

beforeAll(async () => {
  ctx = await createTestApp();
  await seededContext(ctx);
  // A grant with nothing to serve it: no adapter is registered for its platform, which is the shape a
  // platform reaches when its adapter is unconfigured or gone.
  const [account] = await ctx.db.select().from(schema.influencerAccounts).limit(1);
  await ctx.db.insert(schema.socialGrants).values({
    accountId: account!.id,
    platform: account!.platform,
    externalAccountId: 'ext-silent-1',
    accessToken: 'token',
    scopes: [],
  });
  const stub = new UnconfiguredStub();
  Object.defineProperty(stub, 'platform', { value: account!.platform });
  stubForGrantPlatform = stub;
}, 120000);

afterAll(async () => {
  await ctx.close();
});

/** The sweep exactly as the worker wires it, with a budget that lets it proceed and nothing registered. */
const sweepWithNothingToRead = () => {
  const pool = new ScrapingKeyPool(ctx.db);
  const pools = new ScrapingPoolsService(ctx.db, pool);
  // One adapter for the platform, and it is not configured: the grant is real and nothing can answer it,
  // which is what `unconfigured` means.
  const registry = new PlatformRegistry([stubForGrantPlatform]);
  const spend = new SocialSpendService(ctx.db, pools, 'apify', {
    monthlyCapUsd: 100,
    resultPriceUsd: 0.01,
    maxResultsPerCall: 1,
  });
  return new SocialSweepService(ctx.db, new AccountCollectorService(new AdapterOrchestrator(registry), registry), spend);
};

describe('a sweep with nothing to read it with', () => {
  it('says so in the log, naming the platform, instead of returning silently', async () => {
    const logged: string[] = [];
    const capture = (line: unknown) => {
      logged.push(String(line));
    };
    const spies = [
      vi.spyOn(Logger.prototype, 'log').mockImplementation(capture),
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(capture),
      vi.spyOn(Logger.prototype, 'error').mockImplementation(capture),
    ];
    try {
      const summary = await sweepWithNothingToRead().run(new Date('2026-12-14T08:00:00.000Z'));
      // The run reached the provider path and was refused there, rather than being blocked earlier.
      expect(summary.read).toBeGreaterThanOrEqual(1);
      expect(summary.failed.length).toBeGreaterThanOrEqual(1);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }

    // The line that turns "no new posts" into "we could not ask".
    const named = logged.filter((line) => /has a grant but nothing to read it with/.test(line));
    expect(named).toHaveLength(1);
    expect(named[0]).toMatch(/social sweep: [A-Z]+ has a grant/);
    // And the counts line, so a quiet sweep is never silent even when nothing is unconfigured.
    expect(logged.some((line) => /^social sweep: read \d+, written \d+, failed \d+/.test(line))).toBe(true);
  });
});
