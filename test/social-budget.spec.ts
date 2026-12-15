import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { AccountCollectorService } from '../src/modules/social/account-collector.service.js';
import { AdapterOrchestrator } from '../src/modules/social/orchestrator.js';
import { ScrapingPoolsService } from '../src/modules/social/scraping-pools.service.js';
import { ScrapingKeyPool, type PoolKey } from '../src/modules/social/key-pool.js';
import type {
  AccountReading,
  AdapterCapabilities,
  PlatformAdapter,
  PullLimits,
  PullResult,
  SocialPlatform,
} from '../src/modules/social/platform.js';
import { PlatformRegistry } from '../src/modules/social/registry.js';
import { SocialSpendService } from '../src/modules/social/spend.service.js';
import { SocialSweepService } from '../src/modules/social/sweep.service.js';

/**
 * The ceiling in dollars, and the sweep that has to live inside it.
 *
 * Every test here is about one thing: a run that cannot account for the money does not spend it. The
 * provider is a stub that counts its own calls, so "no call was made" is a fact about the test rather
 * than a claim about a log line.
 */
let ctx: TestCtx;
let accountId: string;
let grantPlatform: SocialPlatform;

const KEY: PoolKey = { id: 'key-1', provider: 'apify', secret: 'secret-token', hourlyLimit: 20, monthlyLimit: 1000 };

/** The provider's own account usage, as its API returns it. */
const usageOk = (usd: number): typeof fetch =>
  (async () =>
    new Response(
      JSON.stringify({
        data: {
          totalUsageCreditsUsdAfterVolumeDiscount: usd,
          usageCycle: { startAt: '2026-12-01T00:00:00.000Z', endAt: '2027-01-01T00:00:00.000Z' },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as unknown as typeof fetch;

const usageStatus = (status: number): typeof fetch =>
  (async () => new Response('upstream is unhappy', { status })) as unknown as typeof fetch;

const usageWithoutTotal = (): typeof fetch =>
  (async () =>
    new Response(JSON.stringify({ data: { usageCycle: { startAt: '2026-12-01T00:00:00.000Z' } } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch;

/** A metered platform that counts its calls and remembers the caps it was handed. */
class MeteredStub implements PlatformAdapter {
  readonly platform = 'TIKTOK' as SocialPlatform;
  readonly strategy = 'metered-stub';
  readonly priority = 10;
  readonly capabilities: AdapterCapabilities = {
    accountMetrics: true,
    postMetrics: false,
    postMetricFields: [],
    oauth: false,
    metered: true,
  };
  calls = 0;
  limitsSeen: PullLimits[] = [];
  constructor(private readonly failure: 'none' | 'provider-error' = 'none') {}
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
  async fetchAccountMetrics(_grant: unknown, limits?: PullLimits): Promise<PullResult<{ reading: AccountReading }>> {
    this.calls += 1;
    if (limits) this.limitsSeen.push(limits);
    if (this.failure === 'provider-error') {
      return { ok: false, code: 'PLATFORM_ERROR', detail: 'the actor died mid-run', retryable: true };
    }
    return {
      ok: true,
      reading: { followers: 4242, avatarUrl: null, avgViews: null, avgLikes: null, avgComments: null },
      provenance: { strategy: 'metered-stub', fetchedAt: new Date('2026-12-15T08:00:00.000Z'), raw: { followersCount: 4242 } },
    };
  }
  async fetchPostMetrics(): Promise<PullResult<{ reading: never }>> {
    throw new Error('not used');
  }
  parsePostUrl() {
    return null;
  }
}

const spendService = (input: { cap: number | null; price: number | null; fetchImpl?: typeof fetch; keys?: PoolKey[] }) =>
  new SocialSpendService(
    ctx.db,
    new ScrapingPoolsService(ctx.db, new ScrapingKeyPool(ctx.db, input.keys ?? [KEY])),
    'apify',
    { monthlyCapUsd: input.cap, resultPriceUsd: input.price, maxResultsPerCall: 1 },
    input.fetchImpl ?? usageOk(0),
  );

const sweepWith = (input: {
  stub?: PlatformAdapter;
  cap: number | null;
  price: number | null;
  fetchImpl?: typeof fetch;
  keys?: PoolKey[];
}) => {
  const registry = new PlatformRegistry(input.stub ? [input.stub] : []);
  const accounts = new AccountCollectorService(new AdapterOrchestrator(registry), registry);
  return new SocialSweepService(ctx.db, accounts, spendService(input));
};

const latestReservation = async () => {
  const { rows } = (await ctx.db.execute(sql`
    select state, reserved_usd::float8 as "reservedUsd", reason
    from social_spend_reservations order by created_at desc limit 1
  `)) as unknown as { rows: { state: string; reservedUsd: number; reason: string | null }[] };
  return rows[0] ?? null;
};

beforeAll(async () => {
  ctx = await createTestApp();
  await seededContext(ctx);
  const [account] = await ctx.db.select().from(schema.influencerAccounts).limit(1);
  accountId = account!.id;
  grantPlatform = account!.platform;
  await ctx.db.insert(schema.socialGrants).values({
    accountId,
    platform: account!.platform,
    externalAccountId: 'ext-budget-1',
    accessToken: 'token',
    scopes: [],
  });
}, 120_000);

afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  // Each test starts from a clean ledger and a clock that has never run, so one test's reservation or
  // one test's read cannot decide another's outcome.
  await ctx.db.execute(sql`delete from social_spend_reservations`);
  await ctx.db.execute(sql`delete from social_profile_sync_state`);
});

describe('the monthly ceiling', () => {
  it('reads the billed figure from the provider, not from our own ledger', async () => {
    const spend = spendService({ cap: 50, price: 0.0027, fetchImpl: usageOk(3.25) });
    const billed = await spend.readBilled(new Date('2026-12-15T08:00:00.000Z'));
    expect(billed.ok).toBe(true);
    if (!billed.ok) return;
    expect(billed.usd).toBeCloseTo(3.25, 6);
  });

  it('treats an error, a missing total and a missing key as a failed read rather than zero', async () => {
    const failed = [
      await spendService({ cap: 50, price: 0.0027, fetchImpl: usageStatus(500) }).readBilled(),
      await spendService({ cap: 50, price: 0.0027, fetchImpl: usageWithoutTotal() }).readBilled(),
      await spendService({ cap: 50, price: 0.0027, keys: [] }).readBilled(),
    ];
    for (const read of failed) expect(read.ok).toBe(false);
  });

  it('refuses a reservation that would take the month past its ceiling', async () => {
    const spend = spendService({ cap: 1, price: 0.5 });
    const first = await spend.reserve({ dispatchId: 'dispatch-1', reservedUsd: 0.5, billedUsd: 0 });
    expect(first.ok).toBe(true);
    const second = await spend.reserve({ dispatchId: 'dispatch-2', reservedUsd: 0.5, billedUsd: 0 });
    expect(second.ok).toBe(true);
    const third = await spend.reserve({ dispatchId: 'dispatch-3', reservedUsd: 0.5, billedUsd: 0 });
    expect(third.ok).toBe(false);
    if (third.ok) return;
    expect(third.code).toBe('OVER_CAP');
    expect(await spend.committedUsd()).toBeCloseTo(1, 6);
  });

  it('counts the billed figure when it is larger than the ledger', async () => {
    // Spending this deployment never saw - a call from elsewhere, or usage our ledger has not caught up
    // with - still has to fit under the same ceiling.
    const spend = spendService({ cap: 1, price: 0.5 });
    const reserved = await spend.reserve({ dispatchId: 'dispatch-billed', reservedUsd: 0.2, billedUsd: 0.95 });
    expect(reserved.ok).toBe(false);
    if (reserved.ok) return;
    expect(reserved.code).toBe('OVER_CAP');
  });

  it('refuses to reserve the same dispatch twice', async () => {
    const spend = spendService({ cap: 10, price: 0.5 });
    const first = await spend.reserve({ dispatchId: 'dispatch-same', reservedUsd: 0.1, billedUsd: 0 });
    expect(first.ok).toBe(true);
    const again = await spend.reserve({ dispatchId: 'dispatch-same', reservedUsd: 0.1, billedUsd: 0 });
    expect(again.ok).toBe(false);
    expect(await spend.committedUsd()).toBeCloseTo(0.1, 6);
  });
});

describe('the sweep inside the ceiling', () => {
  const stubFor = () => {
    const stub = new MeteredStub('none');
    // The sweep reads the platform off the grant, so the stub has to serve that platform to be asked at
    // all: the registry decides who answers, and a stub claiming another platform is simply not asked.
    Object.defineProperty(stub, 'platform', { value: grantPlatform });
    return stub;
  };

  it('makes no provider call when the billed figure cannot be read', async () => {
    const stub = stubFor();
    const result = await sweepWith({ stub, cap: 50, price: 0.0027, fetchImpl: usageStatus(503) }).run();
    expect(result.blocked?.code).toBe('USAGE_UNREADABLE');
    expect(stub.calls).toBe(0);
    expect(result.read).toBe(0);
    expect(await latestReservation()).toBeNull();
  });

  it('makes no provider call when no ceiling is configured', async () => {
    const stub = stubFor();
    const result = await sweepWith({ stub, cap: null, price: 0.0027 }).run();
    expect(result.blocked?.code).toBe('NO_CAP');
    expect(stub.calls).toBe(0);
  });

  it('makes no provider call when one result has no configured price', async () => {
    const stub = stubFor();
    const result = await sweepWith({ stub, cap: 50, price: null }).run();
    expect(result.blocked?.code).toBe('NO_PRICE');
    expect(stub.calls).toBe(0);
  });

  it('refuses the call the month cannot afford instead of making it on credit', async () => {
    const stub = stubFor();
    const result = await sweepWith({ stub, cap: 0.001, price: 0.0027, fetchImpl: usageOk(0) }).run();
    expect(result.blocked?.code).toBe('OVER_CAP');
    expect(stub.calls).toBe(0);
  });

  it('reads inside the ceiling, hands the provider the same caps, and starts the clock', async () => {
    const stub = stubFor();
    const sweep = sweepWith({ stub, cap: 50, price: 0.0027, fetchImpl: usageOk(0) });
    const result = await sweep.run(new Date('2026-12-15T08:00:00.000Z'));
    expect(result.written).toBeGreaterThanOrEqual(1);
    expect(result.billedUsd).toBe(0);
    // The provider is told the cap, so a run that misbehaves cannot cost more than was reserved.
    expect(stub.limitsSeen[0]).toEqual({ maxItems: 1, maxTotalChargeUsd: 0.0027 });
    const reservation = await latestReservation();
    expect(reservation?.state).toBe('spent');
    const state = (await ctx.db.execute(sql`
      select last_ok_at as "lastOkAt" from social_profile_sync_state where account_id = ${accountId}::uuid
    `)) as unknown as { rows: { lastOkAt: string }[] };
    expect(state.rows.length).toBe(1);
  });

  it('leaves an account alone while its last read is inside the cadence', async () => {
    const stub = stubFor();
    const sweep = sweepWith({ stub, cap: 50, price: 0.0027, fetchImpl: usageOk(0) });
    const first = await sweep.run(new Date('2026-12-15T08:00:00.000Z'));
    expect(first.read).toBeGreaterThanOrEqual(1);
    const second = await sweep.run(new Date('2026-12-16T08:00:00.000Z'));
    expect(second.read).toBe(0);
    expect(second.skipped).toBeGreaterThanOrEqual(1);
    expect(stub.calls).toBe(first.read);
  });

  it('reads the account again when its handle changed, without waiting out the cadence', async () => {
    const stub = stubFor();
    const sweep = sweepWith({ stub, cap: 50, price: 0.0027, fetchImpl: usageOk(0) });
    await sweep.run(new Date('2026-12-15T08:00:00.000Z'));
    const callsAfterFirst = stub.calls;
    await ctx.db.update(schema.influencerAccounts).set({ handle: 'renamed.account' }).where(eq(schema.influencerAccounts.id, accountId));
    const second = await sweep.run(new Date('2026-12-16T08:00:00.000Z'));
    expect(second.read).toBeGreaterThanOrEqual(1);
    expect(stub.calls).toBeGreaterThan(callsAfterFirst);
  });

  it('keeps the money held for a call whose outcome is unknown', async () => {
    const stub = new MeteredStub('provider-error');
    Object.defineProperty(stub, 'platform', { value: grantPlatform });
    const sweep = sweepWith({ stub, cap: 50, price: 0.0027, fetchImpl: usageOk(0) });
    const result = await sweep.run(new Date('2026-12-15T08:00:00.000Z'));
    expect(result.failed[0]?.code).toBe('PLATFORM_ERROR');
    // Not released: a provider that failed mid-run may still have charged, so the month assumes it did.
    const reservation = await latestReservation();
    expect(reservation?.state).toBe('unknown');
    expect(reservation?.reservedUsd).toBeCloseTo(0.0027, 6);
  });
});
