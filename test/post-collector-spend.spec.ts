import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { AdapterOrchestrator } from '../src/modules/social/orchestrator.js';
import { ScrapingPoolsService } from '../src/modules/social/scraping-pools.service.js';
import { ScrapingKeyPool, type PoolKey } from '../src/modules/social/key-pool.js';
import type {
  AccountGrant,
  AdapterCapabilities,
  PlatformAdapter,
  PostReading,
  PostRef,
  PullLimits,
  PullResult,
  SocialPlatform,
} from '../src/modules/social/platform.js';
import { PlatformRegistry } from '../src/modules/social/registry.js';
import { PostCollectorService } from '../src/modules/social/post-collector.service.js';
import { SocialSpendService } from '../src/modules/social/spend.service.js';

/**
 * The paid post read, inside the same ceiling as the paid profile read.
 *
 * The coverage path reads a submitted post through a metered provider, and until this it was the one paid
 * call in the product with no ceiling at all. Nothing dispatched it yet - which is exactly why it had to be
 * fixed first: the first thing to wire it up would have found a paid call running unbilled and looking fine
 * until the invoice.
 *
 * Every case here is about one rule: a call whose money cannot be accounted for does not happen. The
 * provider is a stub that counts its own calls, so "no call was made" is a fact about the test.
 */
let ctx: TestCtx;

const KEY: PoolKey = { id: 'key-1', provider: 'apify', secret: 'secret-token', hourlyLimit: 20, monthlyLimit: 1000 };

const usageOk = (usd: number): typeof fetch =>
  (async () =>
    new Response(
      JSON.stringify({
        data: { totalUsageCreditsUsdAfterVolumeDiscount: usd, usageCycle: { startAt: '2026-12-01T00:00:00.000Z', endAt: '2027-01-01T00:00:00.000Z' } },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as unknown as typeof fetch;

const usageDown = (): typeof fetch => (async () => new Response('upstream is unhappy', { status: 503 })) as unknown as typeof fetch;

/** A metered provider that counts its calls and remembers the caps it was handed. */
class MeteredPostStub implements PlatformAdapter {
  readonly platform = 'TIKTOK' as SocialPlatform;
  readonly strategy: string = 'metered-post-stub';
  readonly priority = 10;
  readonly capabilities: AdapterCapabilities = {
    accountMetrics: false,
    postMetrics: true,
    postMetricFields: ['views', 'likes', 'comments'],
    oauth: false,
    metered: true,
  };
  calls = 0;
  limitsSeen: (PullLimits | undefined)[] = [];
  answer: PullResult<{ reading: PostReading }> = {
    ok: true,
    reading: { views: 1000, likes: 10, comments: 2, canonicalUrl: 'https://example.test/p/1', publishedAt: null },
  };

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
  async fetchAccountMetrics(): Promise<never> {
    throw new Error('not used');
  }
  async fetchPostMetrics(_grant: AccountGrant, _post: PostRef, limits?: PullLimits): Promise<PullResult<{ reading: PostReading }>> {
    this.calls += 1;
    this.limitsSeen.push(limits);
    return this.answer;
  }
  parsePostUrl(url: string): PostRef | null {
    return url.startsWith('https://example.test/') ? { externalId: url.split('/').pop()! } : null;
  }
}

/** A platform read with the influencer's own grant: nothing is billed per call. */
class FreePostStub extends MeteredPostStub {
  override readonly strategy = 'free-post-stub';
  override readonly capabilities: AdapterCapabilities = {
    accountMetrics: false,
    postMetrics: true,
    postMetricFields: ['views'],
    oauth: true,
    metered: false,
  };
}

const grant: AccountGrant = {
  platform: 'TIKTOK',
  externalAccountId: 'ext-1',
  handle: 'creator',
  accessToken: 'token',
  refreshToken: null,
  expiresAt: null,
  scopes: [],
};

const collector = (
  adapter: PlatformAdapter,
  spend: { cap: number | null; price: number | null; fetchImpl?: typeof fetch },
) => {
  const registry = new PlatformRegistry([adapter]);
  const service = new SocialSpendService(
    ctx.db,
    new ScrapingPoolsService(ctx.db, new ScrapingKeyPool(ctx.db, [KEY])),
    'apify',
    { monthlyCapUsd: spend.cap, resultPriceUsd: spend.price, maxResultsPerCall: 100 },
    spend.fetchImpl ?? usageOk(0),
  );
  return new PostCollectorService(new AdapterOrchestrator(registry), registry, service);
};

const reservations = async () => {
  const { rows } = (await ctx.db.execute(sql`select state, reason, reserved_usd from social_spend_reservations order by created_at`)) as unknown as {
    rows: { state: string; reason: string | null; reserved_usd: number }[];
  };
  return rows;
};

beforeAll(async () => {
  ctx = await createTestApp();
  await seededContext(ctx);
}, 120000);
afterAll(async () => {
  await ctx.close();
});
beforeEach(async () => {
  await ctx.db.execute(sql`delete from social_spend_reservations`);
});

describe('a metered post read lives inside the monthly ceiling', () => {
  it('reserves before the call, hands the provider the same caps, and settles the reservation', async () => {
    const stub = new MeteredPostStub();
    const result = await collector(stub, { cap: 50, price: 0.01 }).collect('https://example.test/p/1', grant);

    expect(result.ok).toBe(true);
    expect(stub.calls).toBe(1);
    // The caps reach the provider as well as the ledger: a reservation for the worst case is only the
    // worst case if the call itself is capped at the same figure.
    expect(stub.limitsSeen[0]).toEqual({ maxItems: 100, maxTotalChargeUsd: 1 });

    const [row] = await reservations();
    expect(row).toMatchObject({ state: 'spent' });
    expect(Number(row!.reserved_usd)).toBeCloseTo(1, 6);
  });

  it('makes no call at all when the provider\'s bill cannot be read', async () => {
    const stub = new MeteredPostStub();
    const result = await collector(stub, { cap: 50, price: 0.01, fetchImpl: usageDown() }).collect('https://example.test/p/1', grant);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.failure.code).toBe('SPEND_BLOCKED');
    expect(result.failure.detail).toContain('USAGE_UNREADABLE');
    // Not the last known figure, not "the reservation covers it": an unreadable bill is a month whose
    // total is unknown, and unknown is the one thing a ceiling cannot absorb.
    expect(stub.calls).toBe(0);
    expect(await reservations()).toHaveLength(0);
  });

  it('makes no call when no budget is configured, and none when no price is', async () => {
    const noCap = new MeteredPostStub();
    const first = await collector(noCap, { cap: null, price: 0.01 }).collect('https://example.test/p/1', grant);
    expect(first.ok).toBe(false);
    if (!first.ok) expect(first.failure.detail).toContain('NO_CAP');
    expect(noCap.calls).toBe(0);

    const noPrice = new MeteredPostStub();
    const second = await collector(noPrice, { cap: 50, price: null }).collect('https://example.test/p/1', grant);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.failure.detail).toContain('NO_PRICE');
    expect(noPrice.calls).toBe(0);
  });

  it('refuses the call when the month has no room left, rather than spending past the ceiling', async () => {
    const stub = new MeteredPostStub();
    // The provider's own bill says the month is already at the ceiling.
    const result = await collector(stub, { cap: 50, price: 0.01, fetchImpl: usageOk(50) }).collect('https://example.test/p/1', grant);
    expect(result.ok).toBe(false);
    expect(stub.calls).toBe(0);
    expect(await reservations()).toHaveLength(0);
  });

  it('gives the reservation back only for a failure that provably cost nothing', async () => {
    const free = new MeteredPostStub();
    free.answer = { ok: false, code: 'RATE_LIMITED', detail: 'quota', retryable: true };
    await collector(free, { cap: 50, price: 0.01 }).collect('https://example.test/p/1', grant);
    expect((await reservations())[0]).toMatchObject({ state: 'released', reason: 'RATE_LIMITED' });

    await ctx.db.execute(sql`delete from social_spend_reservations`);
    const paid = new MeteredPostStub();
    paid.answer = { ok: false, code: 'PLATFORM_ERROR', detail: 'timed out', retryable: true };
    await collector(paid, { cap: 50, price: 0.01 }).collect('https://example.test/p/1', grant);
    // A provider that timed out may still have charged, so the month has to assume it did.
    expect((await reservations())[0]).toMatchObject({ state: 'unknown', reason: 'PLATFORM_ERROR' });
  });

  it('leaves a platform read that costs nothing per call alone: no bill is read and nothing is reserved', async () => {
    const free = new FreePostStub();
    let usageReads = 0;
    const countingFetch: typeof fetch = (async (...args: Parameters<typeof fetch>) => {
      usageReads += 1;
      return usageOk(0)(...args);
    }) as unknown as typeof fetch;

    const result = await collector(free, { cap: 50, price: 0.01, fetchImpl: countingFetch }).collect('https://example.test/p/1', grant);
    expect(result.ok).toBe(true);
    expect(free.calls).toBe(1);
    // It neither needs a budget nor blocks on one that cannot be read.
    expect(usageReads).toBe(0);
    expect(await reservations()).toHaveLength(0);
  });
});
