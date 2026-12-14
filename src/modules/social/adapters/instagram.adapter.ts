import { Injectable } from '@nestjs/common';
import {
  type AccountGrant,
  type AccountReading,
  type AdapterCapabilities,
  type PlatformAdapter,
  type PostReading,
  type PostRef,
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

/** The actor is a browser under the hood; a slow profile can take a minute, and a hang must not. */
const TIMEOUT_MS = 120_000;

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
  };

  private get token(): string | undefined {
    return process.env.APIFY_TOKEN || undefined;
  }

  isConfigured(): boolean {
    return Boolean(this.token);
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
  async fetchAccountMetrics(grant: AccountGrant): Promise<PullResult<{ reading: AccountReading }>> {
    const handle = grant.handle.replace(/^@/, '');
    const run = await this.run({ directUrls: [`https://www.instagram.com/${handle}/`], resultsType: 'details', resultsLimit: 1 });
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
      provenance: { strategy: this.strategy, fetchedAt: run.fetchedAt, raw: item },
    };
  }

  /** Worker B: one post's engagement, from the shortcode parsed out of the submitted URL. */
  async fetchPostMetrics(grant: AccountGrant, post: PostRef): Promise<PullResult<{ reading: PostReading }>> {
    const canonicalUrl = `https://www.instagram.com/p/${post.externalId}/`;
    const run = await this.run({ directUrls: [canonicalUrl], resultsType: 'posts', resultsLimit: 1 });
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
      provenance: { strategy: this.strategy, fetchedAt: run.fetchedAt, raw: item },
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
  private async run(input: Record<string, unknown>): Promise<({ ok: true; items: Item[]; fetchedAt: Date } | Failure)> {
    const token = this.token;
    if (!token) {
      return { ok: false, code: 'NOT_CONFIGURED', detail: 'APIFY_TOKEN is not set, so Instagram cannot be read', retryable: false };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(`${RUN_URL}?token=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
        signal: controller.signal,
      });
    } catch (error) {
      const aborted = (error as Error)?.name === 'AbortError';
      return {
        ok: false,
        code: 'PLATFORM_ERROR',
        detail: aborted ? `The scraper did not answer within ${TIMEOUT_MS / 1000}s` : 'The scraper could not be reached',
        retryable: true,
      };
    } finally {
      clearTimeout(timer);
    }
    const fetchedAt = new Date();

    if (res.status === 401 || res.status === 403) {
      return { ok: false, code: 'NOT_AUTHORIZED', detail: 'The scraper refused the token', retryable: false };
    }
    if (res.status === 429) {
      return { ok: false, code: 'RATE_LIMITED', detail: 'The scraper is over its ceiling', retryable: true };
    }
    if (!res.ok) {
      return { ok: false, code: 'PLATFORM_ERROR', detail: `The scraper answered ${res.status}`, retryable: res.status >= 500 };
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      return { ok: false, code: 'PLATFORM_ERROR', detail: 'The scraper answered with something that is not JSON', retryable: true };
    }
    if (!Array.isArray(body)) {
      return { ok: false, code: 'PLATFORM_ERROR', detail: 'The scraper answered with no dataset', retryable: true };
    }
    return { ok: true, items: body as Item[], fetchedAt };
  }
}
