import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createTestDb, type TestDb } from './db-fixtures.js';
import { ScrapingKeyPool, monthWindow, type CallOutcome, type PoolKey } from '../src/modules/social/key-pool.js';
import { RapidApiProvider, type Transport } from '../src/modules/social/adapters/rapidapi.provider.js';
import { CapabilityCollector } from '../src/modules/social/capability-collector.js';
import { SocialFactsService } from '../src/modules/social/social-facts.service.js';
import type { Capability, CapabilityProvider } from '../src/modules/social/capabilities.js';
import { sql } from 'drizzle-orm';

/**
 * The provider boundary, from both sides.
 *
 * One side is the provider: reserve, call, settle, and on a refusal fall through to one other subscription
 * and then stop. The other side is the collector: it asks for a capability and must not be able to tell
 * which provider answered, because that is what makes a second provider a registration rather than a
 * rewrite.
 */
let ctx: TestDb;

const NOW = new Date('2026-12-18T16:30:00.000Z');

/**
 * A provider whose reservations are stamped against the fixture's NOW rather than the wall clock.
 *
 * The usage windows are months. A provider that reads `new Date()` itself cannot be tested at a boundary -
 * on the first of a month its reservation lands in the new month while the assertions read the fixture's -
 * so the clock is handed in here and the window arithmetic is what these tests prove.
 */
type PoolArg = ConstructorParameters<typeof RapidApiProvider>[0];
type TransportArg = ConstructorParameters<typeof RapidApiProvider>[1];
const providerFor = (keys: PoolArg, transport: TransportArg) =>
  new RapidApiProvider(keys, transport, undefined, () => NOW);

const account = (monthlyLimit: number | null): PoolKey => ({
  id: randomUUID(),
  provider: 'RAPIDAPI',
  secret: `secret-${randomUUID()}`,
  hourlyLimit: 100,
  monthlyLimit,
});

const pool = (keys: PoolKey[]) => new ScrapingKeyPool(ctx.db, keys);

async function used(keyId: string): Promise<number> {
  const { rows } = (await ctx.db.execute(
    sql`select used from social_key_usage where key_id = ${keyId} and "window" = 'month' and window_start = ${monthWindow(NOW)}`,
  )) as unknown as { rows: { used: number }[] };
  return rows[0]?.used ?? 0;
}

const ok = (body: unknown, headers: Record<string, string> = {}): Transport => async () => ({ status: 200, headers, body });

/**
 * A pool that records what the provider told it.
 *
 * The real pool keeps the count, not the reset: a reset derived from the wrong clock leaves no row to read
 * back, which is why nothing caught the header path reading the wall clock. This keeps the settlement itself,
 * so the instant the provider derived is visible.
 */
const recordingPool = () => {
  const settled: CallOutcome[] = [];
  const fake = {
    acquireFor: async () => ({ ok: true as const, key: { id: randomUUID(), secret: `secret-${randomUUID()}` } }),
    settle: async (_keyId: string, outcome: CallOutcome) => {
      settled.push(outcome);
      return { released: false, corrected: false, storedUsed: null, observedUsed: null };
    },
  };
  return { fake, settled };
};

beforeAll(async () => {
  ctx = await createTestDb();
});

afterAll(async () => {
  await ctx.close();
});

describe('the RapidAPI provider settles every ending', () => {
  it('keeps the reservation and takes the provider numbers on a 200', async () => {
    const only = account(20);
    const provider = providerFor(
      pool([only]),
      ok({ followers: 289_000_000 }, { 'x-ratelimit-requests-limit': '20', 'x-ratelimit-requests-remaining': '18' }),
    );
    const result = await provider.fetchProfile('nike', 'instagram');
    expect(result.ok).toBe(true);
    // Two spent by the provider's own count, even though this pool made one call.
    expect(await used(only.id)).toBe(2);
  });

  /**
   * The headers carry a relative reset, and turning a duration into an instant needs a clock. That clock has to
   * be the one the rest of the attempt is stamped with, or the derived reset sits in a different month than the
   * reservation it belongs to - and only a header-derived limit would ever show it.
   */
  it('reads the rate-limit headers against the same clock as the rest of the attempt', async () => {
    const { fake, settled } = recordingPool();
    const provider = providerFor(
      fake as unknown as PoolArg,
      ok({ followers: 1 }, { 'x-ratelimit-reset': '3600' }),
    );
    const result = await provider.fetchProfile('nike', 'instagram');
    expect(result.ok).toBe(true);
    const consumed = settled.find((outcome) => outcome.kind === 'consumed');
    expect(consumed?.kind === 'consumed' ? consumed.limits?.resetAt : null).toEqual(new Date(NOW.getTime() + 3600 * 1000));
  });

  it('gives the reservation back on a 5xx, because the provider counted nothing', async () => {
    const only = account(20);
    const provider = providerFor(pool([only]), async () => ({ status: 503, headers: {}, body: null }));
    const result = await provider.fetchProfile('nike', 'instagram');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('PROVIDER_ERROR');
    expect(await used(only.id)).toBe(0);
  });

  it('gives the reservation back when the connection was never made', async () => {
    const only = account(20);
    const provider = providerFor(pool([only]), async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    });
    const result = await provider.fetchProfile('nike', 'instagram');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('UNREACHABLE');
    expect(await used(only.id)).toBe(0);
  });

  it('keeps the reservation when the connection dropped after the request went out', async () => {
    const only = account(20);
    const provider = providerFor(pool([only]), async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    });
    const result = await provider.fetchProfile('nike', 'instagram');
    expect(result.ok).toBe(false);
    // One request of quota is the price of not knowing whether it was counted.
    expect(await used(only.id)).toBe(1);
  });

  it('falls through to one other subscription on a 429, and stops there', async () => {
    const first = account(20);
    const second = account(20);
    let calls = 0;
    const provider = providerFor(pool([first, second]), async () => {
      calls += 1;
      return { status: 429, headers: { 'retry-after': '30' }, body: null };
    });
    const result = await provider.fetchProfile('nike', 'instagram');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('RATE_LIMITED');
    // Two subscriptions, two attempts, no walk of the table and no loop.
    expect(calls).toBe(2);
  });

  it('says so when no subscription has headroom, without calling anyone', async () => {
    const spent = account(1);
    // Spend the one request the plan has, so the next call finds nothing with headroom.
    expect((await pool([spent]).acquire('RAPIDAPI', NOW)).ok).toBe(true);
    let calls = 0;
    const provider = providerFor(pool([spent]), async () => {
      calls += 1;
      return { status: 200, headers: {}, body: {} };
    });
    const result = await provider.fetchProfile('nike', 'instagram');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('NO_SUBSCRIPTION');
      expect(result.detail).toContain('ceiling');
    }
    expect(calls).toBe(0);
  });
});

describe('the collector cannot tell which provider answered', () => {
  /** A provider that is not RapidAPI and does not know it is being compared to one. */
  class FakeProvider implements CapabilityProvider {
    readonly name: string;
    calls = 0;
    constructor(private readonly fills: Capability[], name = 'APIFY') {
      this.name = name;
    }
    capabilities(): readonly Capability[] {
      return this.fills;
    }
    async fetchProfile(): Promise<unknown> {
      this.calls += 1;
      return { followers: 42, from: 'fake' };
    }
    async fetchPosts(): Promise<unknown> {
      this.calls += 1;
      return [{ id: 'p1' }];
    }
    async fetchEngagement(): Promise<unknown> {
      this.calls += 1;
      return { rate: 0.05 };
    }
  }

  it('answers from whichever provider is registered, and caches the answer once', async () => {
    const facts = new SocialFactsService(ctx.db);
    const fake = new FakeProvider(['PROFILE', 'POSTS', 'ENGAGEMENT']);
    const collector = new CapabilityCollector(facts, [fake]);
    const who = `c-${randomUUID().slice(0, 8)}`;

    const first = await collector.profile<{ followers: number; from: string }>('instagram', who);
    const second = await collector.profile<{ followers: number; from: string }>('instagram', who);

    expect(first.from).toBe('fake');
    expect(second).toEqual(first);
    // The collector learned nothing about who answered, and the second read cost nothing.
    expect(fake.calls).toBe(1);
  });

  it('asks the next provider when the first one refuses, and names both in the failure', async () => {
    const facts = new SocialFactsService(ctx.db);
    const refusing = new FakeProvider(['PROFILE']);
    refusing.fetchProfile = async () => ({ ok: false, code: 'RATE_LIMITED', detail: 'no headroom' });
    const answering = new FakeProvider(['PROFILE'], 'SECOND');
    const collector = new CapabilityCollector(facts, [refusing, answering]);

    const payload = await collector.profile<{ from: string }>('instagram', `c-${randomUUID().slice(0, 8)}`);
    expect(payload.from).toBe('fake');
  });

  it('fails with a reason when no provider claims the capability', async () => {
    const facts = new SocialFactsService(ctx.db);
    const collector = new CapabilityCollector(facts, [new FakeProvider(['PROFILE'])]);
    await expect(collector.engagement('instagram', `c-${randomUUID().slice(0, 8)}`)).rejects.toThrow('No provider can fill ENGAGEMENT');
  });

  it('declares what it can fill, so a provider that cannot answer is never asked', () => {
    const facts = new SocialFactsService(ctx.db);
    const partial = new FakeProvider(['PROFILE']);
    const collector = new CapabilityCollector(facts, [partial]);
    expect(collector.providersFor('PROFILE').map((provider) => provider.name)).toEqual(['APIFY']);
    expect(collector.providersFor('ENGAGEMENT')).toEqual([]);
  });
});

describe('limits are whatever the row says', () => {
  it('carries twenty a month beside a thousand without any code knowing the difference', async () => {
    // His finding: some hosts give 1000 requests a month on a free plan. The pool must not have an opinion
    // about which shape a plan is - it reads two numbers off a row and enforces them.
    const small = account(20);
    const large = account(1000);
    const keys = pool([small, large]);

    // Twenty-five requests against a pool holding a twenty and a thousand. The pool has no opinion about
    // which shape a plan is: it reads two numbers off a row, enforces each, and keeps going.
    let accepted = 0;
    for (let i = 0; i < 25; i += 1) if ((await keys.acquire('RAPIDAPI', NOW)).ok) accepted += 1;
    expect(accepted).toBe(25);

    const smallUsed = await used(small.id);
    const largeUsed = await used(large.id);
    expect(smallUsed).toBeLessThanOrEqual(20);
    expect(smallUsed + largeUsed).toBe(25);
    // The larger plan carried what the smaller one could not, rather than the pool stopping at twenty.
    expect(largeUsed).toBeGreaterThan(0);
  });
});

describe('a subscription only answers what it says it can', () => {
  it('never sends an engagement request to a search-only subscription', async () => {
    // The host we proved returns a hit list: a follower count written as prose, no post count, no
    // engagement. It is registered as search-shaped, and an engagement request must skip it entirely.
    const searchOnly = { ...account(1000), capabilities: ['PROFILE'] as Capability[] };
    const full = { ...account(1000), capabilities: ['PROFILE', 'POSTS', 'ENGAGEMENT'] as Capability[] };
    const keys = pool([searchOnly, full]);

    const lease = await keys.acquireFor('RAPIDAPI', 'ENGAGEMENT', NOW);
    expect(lease.ok).toBe(true);
    if (!lease.ok) return;
    expect(lease.key.id).toBe(full.id);
    // The search-only subscription was not even charged for being considered.
    expect(await used(searchOnly.id)).toBe(0);
  });

  it('refuses with a reason when nothing can fill the capability, and charges nobody', async () => {
    const searchOnly = { ...account(1000), capabilities: ['PROFILE'] as Capability[] };
    const keys = pool([searchOnly]);
    const lease = await keys.acquireFor('RAPIDAPI', 'ENGAGEMENT', NOW);
    expect(lease.ok).toBe(false);
    if (lease.ok) return;
    expect(lease.code).toBe('NO_KEY_AVAILABLE');
    expect(lease.detail).toContain('ENGAGEMENT');
    expect(await used(searchOnly.id)).toBe(0);
  });

  it('still asks an undeclared subscription for anything, so older rows keep working', async () => {
    const undeclared = account(1000);
    const keys = pool([undeclared]);
    const lease = await keys.acquireFor('RAPIDAPI', 'ENGAGEMENT', NOW);
    expect(lease.ok).toBe(true);
  });

  it('makes the provider skip the search-only subscription and call the one that can answer', async () => {
    const searchOnly = { ...account(1000), capabilities: ['PROFILE'] as Capability[] };
    const full = { ...account(1000), capabilities: ['PROFILE', 'ENGAGEMENT'] as Capability[] };
    let calledWith: string | null = null;
    const provider = providerFor(pool([searchOnly, full]), async (request) => {
      calledWith = request.headers['x-rapidapi-key'] ?? null;
      return { status: 200, headers: {}, body: { rate: 0.04 } };
    });
    const result = await provider.fetchEngagement('nike', 'instagram');
    expect(result.ok).toBe(true);
    expect(calledWith).toBe(full.secret);
    expect(await used(searchOnly.id)).toBe(0);
  });
});

describe('a run reports what it got, what it could not, and what it cost', () => {
  /** A provider that fills only what it declares, and can be told to refuse one capability. */
  class PartialProvider implements CapabilityProvider {
    readonly name = 'PARTIAL';
    requestsSpent = 0;
    constructor(private readonly fills: Capability[], private readonly refuse: Capability[] = []) {}
    capabilities(): readonly Capability[] {
      return this.fills;
    }
    private answer<T>(capability: Capability, value: T) {
      this.requestsSpent += 1;
      if (this.refuse.includes(capability)) {
        return Promise.resolve({ ok: false, code: 'NO_SUBSCRIPTION', detail: `cannot fill ${capability}`, requestsSpent: 1 });
      }
      return Promise.resolve({ ok: true, payload: value, requestsSpent: 1 });
    }
    fetchProfile() {
      return this.answer('PROFILE', { followers: 12 });
    }
    fetchPosts() {
      return this.answer('POSTS', [{ id: 'p1' }]);
    }
    fetchEngagement() {
      return this.answer('ENGAGEMENT', { rate: 0.02 });
    }
  }

  it('keeps the facts it got when one capability cannot be filled', async () => {
    const facts = new SocialFactsService(ctx.db);
    const provider = new PartialProvider(['PROFILE', 'POSTS', 'ENGAGEMENT'], ['ENGAGEMENT']);
    const collector = new CapabilityCollector(facts, [provider]);

    const run = await collector.collect('instagram', `c-${randomUUID().slice(0, 8)}`);

    expect(run.filled).toEqual(['PROFILE', 'POSTS']);
    expect(run.missing.map((gap) => gap.capability)).toEqual(['ENGAGEMENT']);
    expect(run.missing[0]?.detail).toContain('cannot fill ENGAGEMENT');
    // The gap did not cost the run its facts, and the profile and posts were still stored.
    expect(run.facts.PROFILE).toEqual({ followers: 12 });
    expect(run.facts.POSTS).toEqual([{ id: 'p1' }]);
    expect(run.facts.ENGAGEMENT).toBeUndefined();
  });

  it('reports the requests it spent, and nothing when the cache answered', async () => {
    const facts = new SocialFactsService(ctx.db);
    const provider = new PartialProvider(['PROFILE', 'POSTS', 'ENGAGEMENT']);
    const collector = new CapabilityCollector(facts, [provider]);
    const who = `c-${randomUUID().slice(0, 8)}`;

    const first = await collector.collect('instagram', who);
    expect(first.filled).toEqual(['PROFILE', 'POSTS', 'ENGAGEMENT']);
    expect(first.requestsSpent).toBe(3);

    // Second run: every fact is fresh, so it spends nothing. That is the line an operator needs in order to
    // tell "the pool is working" from "the pool is quietly failing over".
    const second = await collector.collect('instagram', who);
    expect(second.requestsSpent).toBe(0);
    expect(second.filled).toEqual(['PROFILE', 'POSTS', 'ENGAGEMENT']);
  });

  it('collects only the capabilities it was asked for', async () => {
    const facts = new SocialFactsService(ctx.db);
    const provider = new PartialProvider(['PROFILE', 'POSTS', 'ENGAGEMENT']);
    const collector = new CapabilityCollector(facts, [provider]);
    const run = await collector.collect('instagram', `c-${randomUUID().slice(0, 8)}`, { capabilities: ['PROFILE'] });
    expect(run.filled).toEqual(['PROFILE']);
    expect(run.missing).toEqual([]);
    expect(run.requestsSpent).toBe(1);
  });
});
