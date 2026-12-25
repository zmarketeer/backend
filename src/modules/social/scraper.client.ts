import { Injectable, Optional } from '@nestjs/common';
import { ScrapingPoolsService } from './scraping-pools.service.js';

/**
 * One HTTP call to a metered provider, paid for out of the key pool.
 *
 * This is the only place a scraping key is spent, so it is the only place that can spend one wrongly.
 * It leases a key, calls the provider with whatever headers that provider wants, and on a 429 it rests
 * the key it just used and tries the next one rather than failing the read: a pool whose only response
 * to a refusal is to stop is not a pool. Every other outcome is returned as a typed result, because a
 * collector has to store the reason next to the row it could not fill.
 *
 * The provider name is the caller's, never a platform's: two platforms behind one provider share one
 * allowance, and this file must not learn a platform's name.
 */

export type ScrapeOutcome =
  | { ok: true; body: unknown; keyId: string; pool: string; durationMs: number }
  | { ok: false; code: 'NO_KEY' | 'RATE_LIMITED' | 'NOT_AUTHORIZED' | 'PROVIDER_ERROR'; detail: string; retryable: boolean };

export type ScrapeRequest = {
  /**
   * The job this call belongs to, by name. The job's ordered pool list is data, so the caller names the
   * work and the resolver decides which account pays for it.
   */
  job: string;
  url: string;
  /** The provider's own auth headers, built from the leased secret. The secret never leaves this call. */
  headers: (secret: string) => Record<string, string>;
  /** The provider's own verb. A scraper that starts a run wants POST; a read wants GET. */
  method?: 'GET' | 'POST';
  /** A JSON body, for the providers that take one. The secret is never in it. */
  body?: unknown;
  /** How many keys to try. Three by default: a pool that walks the whole list per call can burn it. */
  maxAttempts?: number;
};

/** How long one provider call may take before it is treated as a provider that did not answer. */
const CALL_TIMEOUT_MS = 120_000;

@Injectable()
export class ScraperClient {
  constructor(
    private readonly pools: ScrapingPoolsService,
    // The second parameter is the seam a test replaces; the deployment always gets global fetch.
    @Optional() private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async getJson(request: ScrapeRequest): Promise<ScrapeOutcome> {
    return this.call({ ...request, method: 'GET' });
  }

  /** The same call with a JSON body, for a provider that starts work rather than answering a read. */
  async postJson(request: ScrapeRequest): Promise<ScrapeOutcome> {
    return this.call({ ...request, method: 'POST' });
  }

  private async call(request: ScrapeRequest): Promise<ScrapeOutcome> {
    const attempts = Math.max(1, request.maxAttempts ?? 3);
    let rateLimited = 0;
    let rejected = 0;
    let lastDetail = '';
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const lease = await this.pools.acquire(request.job);
      if (!lease.ok) {
        // No pool could answer, and the detail names every pool it tried with that pool's own reason, so
        // a sweep says which pools were exhausted instead of blaming the platform.
        return { ok: false, code: 'NO_KEY', detail: lease.detail, retryable: true };
      }
      const accountId = lease.lease.accountId;
      const poolName = lease.lease.pool;
      let response: Response;
      // Measured around the provider's own answer, not around the whole retry loop: a latency figure that
      // included three refusals would describe the pool rather than the provider.
      const startedAt = Date.now();
      try {
        response = await this.fetchImpl(request.url, {
          method: request.method ?? 'GET',
          headers: {
            ...request.headers(lease.lease.secret),
            ...(request.body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
          // A metered read is never answered from a cache: a cached body still costs a unit, and a
          // stale body is worse than a fresh failure.
          cache: 'no-store',
          // A provider that stops answering must end as a failure, not hold the sweep open. Two minutes
          // is longer than any scrape this product makes and shorter than the sweep's own patience.
          signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        });
      } catch (error) {
        // A provider that did not answer is a failure against this account, not against the pool: it is
        // counted so a dead account stops being tried, and the next attempt takes the next account.
        await this.pools.reportFailure(accountId, 'TIMEOUT_OR_NETWORK');
        lastDetail = `${request.job} request failed: ${(error as Error).message}`;
        continue;
      }
      if (response.status === 429) {
        rateLimited += 1;
        lastDetail = `${request.job} refused account ${accountId} with 429`;
        await this.pools.reportRateLimited(accountId, retryAfterSeconds(response), `${request.job} answered 429`);
        continue;
      }
      if (response.status === 401 || response.status === 403) {
        // A rejected credential is rested for an hour and the next account answers. Failing the whole
        // read here would make one revoked key look like a dead provider.
        rejected += 1;
        lastDetail = `${request.job} rejected account ${accountId} with ${response.status}`;
        await this.pools.reportAuthRejected(accountId, `${request.job} answered ${response.status}`);
        continue;
      }
      if (!response.ok) {
        if (response.status >= 500) {
          await this.pools.reportFailure(accountId, `HTTP_${response.status}`);
          lastDetail = `${request.job} returned ${response.status}`;
          continue;
        }
        return {
          ok: false,
          code: 'PROVIDER_ERROR',
          detail: `${request.job} returned ${response.status}`,
          retryable: false,
        };
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch (error) {
        return {
          ok: false,
          code: 'PROVIDER_ERROR',
          detail: `${request.job} returned a body that is not JSON: ${(error as Error).message}`,
          retryable: false,
        };
      }
      await this.pools.reportOk(accountId);
      return { ok: true, body, keyId: accountId, pool: poolName, durationMs: Date.now() - startedAt };
    }
    if (rejected > 0 && rateLimited === 0) {
      return {
        ok: false,
        code: 'NOT_AUTHORIZED',
        detail: `${lastDetail}${rejected > 1 ? ` (and ${rejected - 1} more)` : ''}; every account tried refused its credential`,
        retryable: false,
      };
    }
    return {
      ok: false,
      code: 'RATE_LIMITED',
      detail: `${lastDetail}${rateLimited + rejected > 1 ? ` (and ${rateLimited + rejected - 1} more)` : ''}; every account tried is resting`,
      retryable: true,
    };
  }
}

/** The provider's own retry window when it sends one, in seconds. Null when it sends none. */
export function retryAfterSeconds(response: Response): number | null {
  const header = response.headers.get('retry-after');
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds > 0) return seconds;
  const at = Date.parse(header);
  if (Number.isNaN(at)) return null;
  const delta = (at - Date.now()) / 1000;
  return delta > 0 ? delta : null;
}
