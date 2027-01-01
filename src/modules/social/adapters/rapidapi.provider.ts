import { Injectable, Optional } from '@nestjs/common';
import { ScrapingKeyPool, type CallOutcome } from '../key-pool.js';
import { parseProviderLimits } from '../provider-headers.js';
import type { Capability, CapabilityProvider, Platform } from '../capabilities.js';

/**
 * One provider behind the pool: a metered host, called with whatever endpoint answers the capability.
 *
 * The provider owns three things the collector must not: which URL answers a capability on this host,
 * which subscription pays for the call, and what a failure means. Everything the collector sees is a
 * capability answered or a typed refusal with a reason.
 *
 * The one thing this file deliberately does not own is which endpoint answers engagement. On this host a
 * profile read can carry followers and a media count in one call, while engagement needs the posts and
 * then the posts' own fields; both are one `fetchEngagement` here, so the cost of that difference is
 * visible in the quota and invisible to the caller.
 */

/** One HTTP exchange, as the provider needs it. A test replaces this and never opens a socket. */
export type TransportRequest = {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: unknown;
};

export type TransportResponse = {
  status: number;
  headers: Record<string, string>;
  body: unknown;
};

export type Transport = (request: TransportRequest) => Promise<TransportResponse>;

export type ProviderResult<T> =
  | { ok: true; payload: T; provider: string; requestsSpent: number }
  | { ok: false; code: 'NO_SUBSCRIPTION' | 'RATE_LIMITED' | 'NOT_AUTHORIZED' | 'PROVIDER_ERROR' | 'UNREACHABLE'; detail: string; retryable: boolean; requestsSpent: number };

/** How many subscriptions one request may try. Two: one fall-through, never a walk of the whole table. */
const MAX_ATTEMPTS = 2;

/** The host this provider calls. Kept here because the host is the provider's, not the platform's. */
export const RAPIDAPI_PROVIDER = 'RAPIDAPI';

/**
 * The RapidAPI host that answers Instagram on this plan. Exported because the account verifier has to call the
 * same host: two literals would let the check pass against one host while the collector calls another.
 */
export const RAPIDAPI_DEFAULT_HOST = 'instagram-scraper-api4.p.rapidapi.com';

/**
 * The endpoints this host answers each capability with, per platform.
 *
 * `POST /search_ig.php` is a search hit list: it carries a follower count as prose and no engagement at
 * all, so it is the cheap answer to "who is this" and not an answer to "how did this post do". The profile
 * and posts endpoints are the ones that carry the numbers a campaign is measured on.
 */
const ENDPOINTS: Record<Platform, Partial<Record<Capability, { path: string; method: 'GET' | 'POST' }>>> = {
  instagram: {
    PROFILE: { path: '/ig_get_fb_profile.php', method: 'GET' },
    POSTS: { path: '/get_ig_user_posts.php', method: 'GET' },
    ENGAGEMENT: { path: '/get_ig_user_posts.php', method: 'GET' },
    // POST_CONTENT is absent on purpose: this host answers a search hit list and a user's post list, neither of
    // which carries what a post says. A missing entry is a route that does not exist, and `capabilities()` below
    // says the same thing - the registry reports the archive capability as unconfigured rather than pretending
    // the numbers are the whole post.
  },
};

/**
 * Why a request that never got an answer is either a request that was spent or one that was not.
 *
 * The distinction is the whole reason the pool can give a reservation back safely. A refused connection
 * or an unresolvable host means the provider never saw the request. A reset after the request went out, or
 * a timeout waiting for headers, means it may have been counted - and that one keeps its reservation.
 */
const NEVER_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT']);

export function classifyNetworkFailure(error: unknown): { kind: 'unspent' | 'unknown'; code: string } {
  const seen = error as { code?: string; cause?: { code?: string }; name?: string } | null;
  const code = seen?.cause?.code ?? seen?.code ?? seen?.name ?? 'FETCH_FAILED';
  return { kind: NEVER_SENT.has(code) ? 'unspent' : 'unknown', code };
}

@Injectable()
export class RapidApiProvider implements CapabilityProvider {
  readonly name = RAPIDAPI_PROVIDER;

  constructor(
    private readonly pool: ScrapingKeyPool,
    // The seam: a test hands in a function, the deployment gets a real fetch in the wiring.
    @Optional() private readonly transport?: Transport,
    @Optional() private readonly host = RAPIDAPI_DEFAULT_HOST,
    /**
     * What the reservation is stamped against.
     *
     * Injected rather than read from the wall clock at the call site, because the usage windows are months and
     * a provider that reads `new Date()` itself cannot be tested at a boundary: the reservation lands in the
     * month the test is not looking at, and the failure only appears on the first of a month. Nothing changes
     * at runtime - the default is the same clock - and a test can now hand in the instant its fixtures name.
     */
    @Optional() private readonly now: () => Date = () => new Date(),
  ) {}

  capabilities(): readonly Capability[] {
    return ['PROFILE', 'POSTS', 'ENGAGEMENT'];
  }

  fetchProfile(handle: string, platform: Platform): Promise<ProviderResult<unknown>> {
    return this.fetch('PROFILE', handle, platform);
  }

  fetchPosts(handle: string, platform: Platform): Promise<ProviderResult<unknown>> {
    return this.fetch('POSTS', handle, platform);
  }

  fetchEngagement(handle: string, platform: Platform): Promise<ProviderResult<unknown>> {
    return this.fetch('ENGAGEMENT', handle, platform);
  }

  /**
   * Reserve, call, settle - and on a refusal, fall through to one other subscription.
   *
   * The order matters. The reservation is taken before the call so two workers cannot spend the same last
   * request; the call is made outside the reservation so a crash costs a request rather than the pool's
   * consistency; and the settlement is what tells the pool whether the request was really spent. A
   * `unspent` outcome gives it back, which is why a provider having a bad minute does not quietly eat a
   * free tier.
   */
  private async fetch(capability: Capability, handle: string, platform: Platform): Promise<ProviderResult<unknown>> {
    const endpoint = ENDPOINTS[platform]?.[capability];
    if (!endpoint) {
      return { ok: false, code: 'PROVIDER_ERROR', detail: `This provider has no ${capability} endpoint for ${platform}`, retryable: false, requestsSpent: 0 };
    }
    const transport = this.transport;
    if (!transport) {
      return { ok: false, code: 'PROVIDER_ERROR', detail: 'No transport is wired for this provider', retryable: false, requestsSpent: 0 };
    }

    let lastRefusal: ProviderResult<never> | null = null;
    let requestsSpent = 0;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      // The capability is handed to the pool, so a subscription that has declared it cannot answer this is
      // not spent on a call whose answer would be thrown away.
      const lease = await this.pool.acquireFor(RAPIDAPI_PROVIDER, capability, this.now());
      if (!lease.ok) {
        // No subscription has headroom. That is not a retryable provider error - it is the pool saying so,
        // with the reason it gathered from every subscription it considered.
        return { ok: false, code: 'NO_SUBSCRIPTION', detail: lease.detail, retryable: true, requestsSpent };
      }
      const keyId = lease.key.id;
      // A reservation was taken, so this attempt costs a request unless the settlement gives it back. The
      // count is what the run's log reports: on a twenty-a-month plan, "how many did this cost" is the
      // question that matters.
      requestsSpent += 1;
      const url = `https://${this.host}${endpoint.path}?username_or_id_or_url=${encodeURIComponent(handle)}`;

      let response: TransportResponse;
      try {
        response = await transport({
          url,
          method: endpoint.method,
          headers: { 'x-rapidapi-key': lease.key.secret, 'x-rapidapi-host': this.host, Accept: 'application/json' },
        });
      } catch (error) {
        // The one place the pool's `unspent` case comes from: a failure we can classify.
        const failure = classifyNetworkFailure(error);
        const outcome: CallOutcome = { kind: failure.kind, code: failure.code };
        await this.pool.settle(keyId, outcome, this.now());
        lastRefusal = { ok: false, code: 'UNREACHABLE', detail: `${failure.code} (${failure.kind})`, retryable: true, requestsSpent };
        // A request that was never sent is safe to try again somewhere else. One whose fate is unknown is
        // not: retrying it spends a second request on an answer that may already have been paid for, which
        // is the same double-spend the reservation exists to prevent, only by the back door.
        if (failure.kind === 'unknown') return lastRefusal;
        continue;
      }

      // The headers are read against the same instant as the reservation: a relative reset is a duration, so
      // the clock that turns it into an instant is part of what the attempt is stamped with.
      const limits = parseProviderLimits(response.headers, this.now());
      if (response.status >= 200 && response.status < 300) {
        await this.pool.settle(keyId, { kind: 'consumed', limits }, this.now());
        return { ok: true, payload: response.body, provider: this.name, requestsSpent };
      }

      if (response.status === 429) {
        await this.pool.settle(keyId, { kind: 'rate_limited', retryAfterSeconds: limits?.retryAfterSeconds ?? null, code: 'RATE_LIMITED' }, this.now());
        lastRefusal = { ok: false, code: 'RATE_LIMITED', detail: 'The provider refused with 429', retryable: true, requestsSpent };
        continue;
      }

      if (response.status === 401 || response.status === 403) {
        await this.pool.settle(keyId, { kind: 'refused', code: `HTTP_${response.status}` }, this.now());
        lastRefusal = { ok: false, code: 'NOT_AUTHORIZED', detail: `The provider refused the credential with ${response.status}`, retryable: false, requestsSpent };
        continue;
      }

      // A 5xx before any usable body: the provider answered nothing, so it counted nothing. The reservation
      // goes back rather than being spent on an answer that does not exist.
      await this.pool.settle(keyId, { kind: 'unspent', code: `HTTP_${response.status}` }, this.now());
      lastRefusal = { ok: false, code: 'PROVIDER_ERROR', detail: `The provider answered ${response.status}`, retryable: true, requestsSpent };
    }

    return lastRefusal ?? { ok: false, code: 'PROVIDER_ERROR', detail: 'The provider did not answer', retryable: true, requestsSpent };
  }
}
