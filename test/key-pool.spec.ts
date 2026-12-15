import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestCtx } from './helpers.js';
import { ScrapingKeyPool, hourWindow, loadKeyPool, monthWindow, type PoolKey } from '../src/modules/social/key-pool.js';
import { ScraperClient } from '../src/modules/social/scraper.client.js';
import { ScrapingPoolsService } from '../src/modules/social/scraping-pools.service.js';

/**
 * The pool, held to the properties that keep a paid provider from being spent twice.
 *
 * The interesting cases are the ones a single call cannot see: two collectors asking at the same
 * instant, a month that is spent while the hour still has room, and a 429 that must rest one key and
 * hand the work to another. Every ceiling here is a number the test owns, because the numbers belong
 * to the provider's plan and this product must never invent one.
 */
let ctx: TestCtx;

const key = (id: string, hourlyLimit: number, monthlyLimit: number, provider = 'RAPIDAPI'): PoolKey => ({
  id,
  provider,
  secret: `secret-${id}`,
  hourlyLimit,
  monthlyLimit,
});

const NOW = new Date('2026-12-12T09:20:00.000Z');

const pool = (keys: PoolKey[]) => new ScrapingKeyPool(ctx.db, keys);

beforeAll(async () => {
  ctx = await createTestApp();
});

afterAll(async () => {
  await ctx.close();
});

describe('the key pool', () => {
  it('stops handing out a key at its hourly ceiling and says which ceiling', async () => {
    const keys = pool([key('hourly-a', 2, 100)]);
    expect((await keys.acquire('RAPIDAPI', NOW)).ok).toBe(true);
    expect((await keys.acquire('RAPIDAPI', NOW)).ok).toBe(true);
    const third = await keys.acquire('RAPIDAPI', NOW);
    expect(third.ok).toBe(false);
    if (third.ok) return;
    expect(third.code).toBe('NO_KEY_AVAILABLE');
    expect(third.detail).toContain('ceiling');
    // The next hour is a fresh window with the same key, not a key that stayed spent.
    const nextHour = new Date(NOW.getTime() + 60 * 60 * 1000);
    expect((await keys.acquire('RAPIDAPI', nextHour)).ok).toBe(true);
  });

  it('enforces the month even when the hour still has room', async () => {
    const keys = pool([key('monthly-a', 100, 1)]);
    expect((await keys.acquire('RAPIDAPI', NOW)).ok).toBe(true);
    const second = await keys.acquire('RAPIDAPI', new Date(NOW.getTime() + 60 * 60 * 1000));
    expect(second.ok).toBe(false);
    // A new month is a new window: the same key is usable again on the first of the next month.
    const nextMonth = new Date(monthWindow(NOW).getTime() + 32 * 24 * 60 * 60 * 1000);
    expect((await keys.acquire('RAPIDAPI', nextMonth)).ok).toBe(true);
  });

  it('spends one allowance across two platforms on the same provider', async () => {
    // The pool is keyed by provider, so a platform that arrives later draws on the allowance that is
    // already here: this is why a new platform is an adapter and nothing else.
    const keys = pool([key('shared-a', 100, 100)]);
    const first = await keys.acquire('RAPIDAPI', NOW);
    const second = await keys.acquire('RAPIDAPI', NOW);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.key.id).toBe('shared-a');
    expect(second.key.id).toBe('shared-a');
    const status = await keys.status('RAPIDAPI', NOW);
    expect(status[0]?.hourlyUsed).toBe(2);
  });

  it('never lets two acquires take the last unit of an hour', async () => {
    const keys = pool([key('race-a', 1, 100)]);
    const results = await Promise.all([
      keys.acquire('RAPIDAPI', NOW),
      keys.acquire('RAPIDAPI', NOW),
      keys.acquire('RAPIDAPI', NOW),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
  });

  it('rests the key a 429 named and hands the next call to another key', async () => {
    const keys = pool([key('rest-a', 100, 100), key('rest-b', 100, 100)]);
    const first = await keys.acquire('RAPIDAPI', NOW);
    expect(first.ok).toBe(true);
    const restingId = first.ok ? first.key.id : '';
    const until = await keys.reportRateLimited(restingId, 120, NOW);
    expect(until.toISOString()).toBe(new Date(NOW.getTime() + 120_000).toISOString());
    const next = await keys.acquire('RAPIDAPI', NOW);
    expect(next.ok).toBe(true);
    if (!next.ok) return;
    expect(next.key.id).not.toBe(restingId);
    // After the rest ends, the key is back in the pool rather than retired.
    const later = await keys.acquire('RAPIDAPI', new Date(NOW.getTime() + 121_000));
    expect(later.ok).toBe(true);
  });

  it('never shortens a rest that is already in force', async () => {
    const keys = pool([key('short-a', 100, 100)]);
    await keys.reportRateLimited('short-a', 600, NOW);
    const until = await keys.reportRateLimited('short-a', 5, NOW);
    expect(until.toISOString()).toBe(new Date(NOW.getTime() + 600_000).toISOString());
  });

  it('says no key is configured rather than borrowing another provider', async () => {
    const keys = pool([key('rapid-a', 10, 10, 'RAPIDAPI'), key('apify-a', 10, 10, 'APIFY')]);
    const result = await keys.acquire('APIFY', NOW);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.key.id).toBe('apify-a');
    const missing = await keys.acquire('NOBODY', NOW);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('NO_KEY_CONFIGURED');
  });

  it('never returns a secret from the status read a screen uses', async () => {
    const keys = pool([key('quiet-a', 10, 10)]);
    await keys.acquire('RAPIDAPI', NOW);
    const status = await keys.status('RAPIDAPI', NOW);
    expect(JSON.stringify(status)).not.toContain('secret-quiet-a');
    expect(status[0]).toMatchObject({ id: 'quiet-a', hourlyUsed: 1, hourlyLimit: 10, monthlyUsed: 1 });
  });
});

describe('the scraper client', () => {
  it('rests the key the provider refused and finishes the read on the next key', async () => {
    const keys = pool([key('client-a', 100, 100), key('client-b', 100, 100)]);
    const used: string[] = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      const header = (init?.headers as Record<string, string>)['x-api-key'];
      used.push(header);
      if (used.length === 1) {
        return new Response('slow down', { status: 429, headers: { 'retry-after': '90' } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    const client = new ScraperClient(new ScrapingPoolsService(ctx.db, keys), fetchImpl);
    const result = await client.getJson({
      job: 'RAPIDAPI',
      url: 'https://provider.test/instagram/user',
      headers: (secret) => ({ 'x-api-key': secret }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.body).toEqual({ ok: true });
    // Two keys were spent, one each: the refused one is resting, not retired.
    expect(used).toHaveLength(2);
    expect(new Set(used).size).toBe(2);
    const status = await keys.status('RAPIDAPI');
    expect(status.filter((row) => row.restingUntil !== null)).toHaveLength(1);
  });

  it('reports a pool with nothing left as NO_KEY, not as a platform failure', async () => {
    const keys = pool([key('empty-a', 1, 100)]);
    const fetchImpl = (async () =>
      new Response('nope', { status: 429, headers: { 'retry-after': '3600' } })) as unknown as typeof fetch;
    const client = new ScraperClient(new ScrapingPoolsService(ctx.db, keys), fetchImpl);
    const result = await client.getJson({
      job: 'RAPIDAPI',
      url: 'https://provider.test/x',
      headers: (secret) => ({ 'x-api-key': secret }),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // The only key is now resting and at its hourly ceiling, so the second attempt has nothing to
    // lease and the reason names the pool rather than the platform.
    expect(result.code).toBe('NO_KEY');
    expect(result.detail).toContain('RAPIDAPI');
  });
});

describe('reading the pool from configuration', () => {
  it('drops an entry it cannot read, by position and id, and keeps the rest', () => {
    const raw = JSON.stringify([
      { id: 'good', provider: 'RAPIDAPI', secret: 's1', hourlyLimit: 100, monthlyLimit: 1000 },
      { id: 'no-limits', provider: 'RAPIDAPI', secret: 's2' },
      { id: 'good', provider: 'APIFY', secret: 's3', hourlyLimit: 5, monthlyLimit: 50 },
    ]);
    const loaded = loadKeyPool(raw);
    expect(loaded.keys.map((entry) => entry.id)).toEqual(['good']);
    expect(loaded.rejected).toHaveLength(2);
    expect(loaded.rejected[0]).toContain('no-limits');
    expect(loaded.rejected[1]).toContain('duplicate');
    // A rejection names the entry, never the secret it carried.
    expect(loaded.rejected.join(' ')).not.toContain('s2');
  });

  it('is empty, not broken, when nothing is configured', () => {
    expect(loadKeyPool(undefined)).toEqual({ keys: [], rejected: [] });
    expect(loadKeyPool('not json')).toEqual({ keys: [], rejected: ['SOCIAL_SCRAPER_KEYS is not JSON'] });
  });

  it('counts an hour and a month in UTC, so a window cannot start twice', () => {
    expect(hourWindow(new Date('2026-12-12T09:59:59.000Z')).toISOString()).toBe('2026-12-12T09:00:00.000Z');
    expect(hourWindow(new Date('2026-12-12T10:00:00.000Z')).toISOString()).toBe('2026-12-12T10:00:00.000Z');
    expect(monthWindow(new Date('2026-12-31T23:00:00.000Z')).toISOString()).toBe('2026-12-01T00:00:00.000Z');
  });
});
