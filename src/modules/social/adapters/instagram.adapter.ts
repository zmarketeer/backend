import { Injectable, Optional } from '@nestjs/common';
import { ScraperClient } from '../scraper.client.js';
import {
  type AccountGrant,
  type AccountReading,
  type AdapterCapabilities,
  type PlatformAdapter,
  type PostReading,
  type PostRef,
  type PullLimits,
  type PullResult,
} from '../platform.js';

/**
 * Apify's Instagram Scraper, called synchronously and read from its dataset.
 *
 * Instagram publishes nothing an unauthenticated read can use: the Graph API needs a professional
 * account, an app review and a token per influencer, and the public page is a login wall. A scraper is
 * the honest route, and Apify's is the one this product buys, under two ceilings the key pool enforces
 * (twenty runs an hour, a thousand a month).
 *
 * The actor id and its input fields are the provider's, read from its own API page, not guessed. Every
 * failure is a typed result, never a throw, so a collector can write "not measured" with the reason
 * next to the row instead of a zero that would read as a real number.
 */
const ACTOR = 'apify~instagram-scraper';
const RUN_URL = `https://api.apify.com/v2/actors/${ACTOR}/run-sync-get-dataset-items`;


type FailureCode =
  | 'NOT_CONFIGURED'
  | 'NOT_AUTHORIZED'
  | 'TOKEN_EXPIRED'
  | 'POST_NOT_FOUND'
  | 'UNSUPPORTED'
  | 'RATE_LIMITED'
  | 'PLATFORM_ERROR';

type Failure = { ok: false; code: FailureCode; detail: string; retryable: boolean };

/** One item the actor returns, narrowed to the fields this adapter reads. Everything else is kept. */
type Item = {
  shortCode?: string;
  url?: string;
  likesCount?: number;
  commentsCount?: number;
  videoPlayCount?: number;
  timestamp?: string;
  ownerUsername?: string;
  followersCount?: number;
  profilePicUrl?: string;
  profilePicUrlHD?: string;
  [key: string]: unknown;
};

/**
 * The shape of a post URL an influencer submits. Instagram puts the shortcode after one of four
 * segments, and the profile and story shapes carry no post at all, so they parse to null.
 */
export function parseInstagramPostUrl(url: string): PostRef | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
  if (host !== 'instagram.com' && !host.endsWith('.instagram.com')) return null;
  const parts = parsed.pathname.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  const [segment, shortCode] = parts;
  if (!['p', 'reel', 'reels', 'tv'].includes(segment as string)) return null;
  if (!shortCode || !/^[A-Za-z0-9_-]+$/.test(shortCode)) return null;
  return { externalId: shortCode };
}

@Injectable()
export class InstagramAdapter implements PlatformAdapter {
  readonly strategy = 'apify-instagram-scraper';
  // Below an official API on purpose: if Instagram ever answers directly for an account, that route
  // runs first and this one is only reached when it refuses.
  readonly priority = 50;
  readonly platform = 'INSTAGRAM' as const;

  readonly capabilities: AdapterCapabilities = {
    accountMetrics: true,
    postMetrics: true,
    // The public post carries likes and comments. Views exist only for video and reels, so a photo
    // post's views stay null rather than becoming a zero.
    postMetricFields: ['views', 'likes', 'comments'],
    oauth: false,
    // Every result this route returns is billed to the provider's account, which is why a read has to
    // be reserved for out of a monthly ceiling before it is made.
    metered: true,
  };

  /**
   * The key comes from the pool, never from this file's own environment variable.
   *
   * One secret, one place: `ScrapingKeyPool` already holds the provider keys with their two ceilings and
   * rests one that a provider refuses. An adapter that read its own token would be a second home for a
   * secret, and the ceilings would not apply to it.
   */
  constructor(@Optional() private readonly client?: ScraperClient) {}

  isConfigured(): boolean {
    return Boolean(this.client);
  }

  /** A scraper has no authorization step. The grant is an influencer's handle, not a token. */
  authorizeUrl(_input: { state: string; redirectUri: string }): string {
    throw new Error('The Instagram scraper does not authorize: it reads a public profile by handle, so there is no consent screen');
  }

  async exchangeCode(_input: { code: string; redirectUri: string }): Promise<PullResult<{ grant: AccountGrant }>> {
    return {
      ok: false,
      code: 'UNSUPPORTED',
      detail: 'The Instagram scraper has no code exchange; the account is read by handle',
      retryable: false,
    };
  }

  /** Nothing expires, because nothing was granted. A grant passed through is still the same grant. */
  async refresh(grant: AccountGrant): Promise<PullResult<{ grant: AccountGrant }>> {
    return { ok: true, grant };
  }

  /** Worker A: the profile's own numbers. */
  async fetchAccountMetrics(grant: AccountGrant, limits?: PullLimits): Promise<PullResult<{ reading: AccountReading }>> {
    const handle = grant.handle.replace(/^@/, '');
    const run = await this.run({ directUrls: [`https://www.instagram.com/${handle}/`], resultsType: 'details', resultsLimit: 1 }, limits, 'instagram-profile');
    if (!run.ok) return run;
    const item = run.items.find((row) => typeof row.followersCount === 'number') ?? run.items[0];
    if (!item) {
      return { ok: false, code: 'NOT_AUTHORIZED', detail: `The scraper returned no profile for ${handle}`, retryable: false };
    }
    return {
      ok: true,
      reading: {
        followers: typeof item.followersCount === 'number' ? item.followersCount : null,
        avatarUrl: item.profilePicUrlHD ?? item.profilePicUrl ?? null,
        // The profile read publishes no per-post averages, and averaging the last few posts here would
        // be a number this product invented rather than one Instagram published.
        avgViews: null,
        avgLikes: null,
        avgComments: null,
      },
      provenance: {
        strategy: this.strategy,
        fetchedAt: run.fetchedAt,
        raw: item,
        pool: run.pool,
        items: run.items.length,
        scrapingAccountId: run.scrapingAccountId,
        durationMs: run.durationMs,
      },
    };
  }

  /** Worker B: one post's engagement, from the shortcode parsed out of the submitted URL. */
  async fetchPostMetrics(grant: AccountGrant, post: PostRef, limits?: PullLimits): Promise<PullResult<{ reading: PostReading }>> {
    const canonicalUrl = `https://www.instagram.com/p/${post.externalId}/`;
    // The same caps the profile read takes. A post read is a metered call like any other, and a call
    // that cannot be capped cannot be reserved for.
    const run = await this.run({ directUrls: [canonicalUrl], resultsType: 'posts', resultsLimit: 1 }, limits, 'post-engagement');
    if (!run.ok) return run;
    const item = run.items.find((row) => row.shortCode === post.externalId) ?? run.items[0];
    if (!item) {
      return { ok: false, code: 'POST_NOT_FOUND', detail: `The scraper returned nothing for ${post.externalId}`, retryable: false };
    }
    const num = (value: unknown) => (typeof value === 'number' ? value : null);
    return {
      ok: true,
      reading: {
        views: num(item.videoPlayCount),
        likes: num(item.likesCount),
        comments: num(item.commentsCount),
        canonicalUrl: item.url ?? canonicalUrl,
        publishedAt: item.timestamp ? new Date(item.timestamp) : null,
      },
      provenance: {
        strategy: this.strategy,
        fetchedAt: run.fetchedAt,
        raw: item,
        pool: run.pool,
        items: run.items.length,
        scrapingAccountId: run.scrapingAccountId,
        durationMs: run.durationMs,
      },
    };
  }

  parsePostUrl(url: string): PostRef | null {
    return parseInstagramPostUrl(url);
  }

  /**
   * One synchronous actor run, and the time it answered.
   *
   * The token goes in the query string because that is the provider's contract; it is never logged,
   * never put in a failure detail, and never in the raw body this returns.
   */
  private async run(
    input: Record<string, unknown>,
    limits?: PullLimits,
    job = 'instagram-profile',
  ): Promise<{ ok: true; items: Item[]; fetchedAt: Date; pool: string; scrapingAccountId: string; durationMs: number } | Failure> {
    if (!this.client) {
      return {
        ok: false,
        code: 'NOT_CONFIGURED',
        detail: 'No scraping provider is configured, so Instagram cannot be read',
        retryable: false,
      };
    }
    // The ceiling travels with the call, in the provider's own units: `maxItems` caps what we are
    // charged for and `maxTotalChargeUsd` caps the whole run, so a call can never cost more than the
    // amount the sweep reserved for it, even if the actor returns more than asked.
    const url = new URL(RUN_URL);
    if (limits) {
      url.searchParams.set('maxItems', String(limits.maxItems));
      url.searchParams.set('maxTotalChargeUsd', limits.maxTotalChargeUsd.toFixed(6));
    }
    // The client owns the timeout: a scraper run is a browser under the hood and a slow profile can take
    // a minute, but a hung run must end as a typed failure rather than hold the sweep.
    const outcome = await this.client.postJson({
      job,
      url: url.toString(),
      // Apify takes its token in the query string, which is why the secret is appended here and not
      // put in a header: this is the provider's own contract.
      headers: (secret) => ({ Authorization: `Bearer ${secret}` }),
      body: input,
    });
    const fetchedAt = new Date();
    if (!outcome.ok) {
      const map: Record<string, FailureCode> = {
        NO_KEY: 'NOT_CONFIGURED',
        RATE_LIMITED: 'RATE_LIMITED',
        NOT_AUTHORIZED: 'NOT_AUTHORIZED',
        PROVIDER_ERROR: 'PLATFORM_ERROR',
      };
      return { ok: false, code: map[outcome.code] ?? 'PLATFORM_ERROR', detail: outcome.detail, retryable: outcome.retryable };
    }
    if (!Array.isArray(outcome.body)) {
      return { ok: false, code: 'PLATFORM_ERROR', detail: 'The scraper answered with no dataset', retryable: true };
    }
    return {
      ok: true,
      items: outcome.body as Item[],
      fetchedAt,
      pool: outcome.pool,
      scrapingAccountId: outcome.keyId,
      durationMs: outcome.durationMs,
    };
  }
}
