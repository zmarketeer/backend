import type { Capability, Platform } from '../capabilities.js';

/**
 * The provider contract the collectors talk to (WORK.md section 6, items 1-2).
 *
 * A provider is a route to a fact, not a client of one endpoint: the same platform can be served by its own
 * API, by a scraper, by a manual import, and the collector asks for a capability and does not learn which of
 * them answered. This sits beside the existing `PlatformRegistry` rather than replacing it - the registry
 * already answers "which adapters serve this platform, in what order", and what it does not answer is
 * "which of them can fill this capability", which is what a collector actually needs.
 */
/**
 * Which kind of route answered.
 *
 * `mock` is its own value rather than a flavour of `scraper`, and that is the fence in WORK.md item 39: a fact's
 * provenance is what a caller reads, so a fake must never be able to report itself as a real route. A test that
 * asserts the scraper answered fails on a mock instead of passing.
 */
export type ProviderStrategy = 'official_api' | 'scraper' | 'manual' | 'mock';

/**
 * Why a provider could not answer. Three kinds, and the difference between them is what the caller does next,
 * which is why they are a value rather than an exception: an exception says "something went wrong", and these
 * say "try the next provider", "this provider never had it" and "stop, the thing is gone".
 */
export type ProviderRefusalType =
  // The provider could answer later: a rate limit, a timeout, a 5xx, a key in cooldown. The chain moves on.
  | 'TRANSIENT'
  // This provider cannot answer this question at all: a capability it does not carry, a post type it does not
  // read. Asking again changes nothing, so the chain moves on and the attempt is recorded as unsupported.
  | 'UNSUPPORTED'
  // The account or post no longer exists. The chain stops: a second provider cannot resurrect what the platform
  // removed, and asking it would spend a call to learn the same thing.
  | 'GONE';

export type ProviderRefusal = {
  type: ProviderRefusalType;
  /** The provider's own words, kept for the attempt log. Never the thing the caller branches on. */
  reason: string;
  /** For TRANSIENT: what the provider suggests, when it says. A retry hint, not a promise. */
  retryAfterSeconds?: number;
};

export type ProviderResult<T> = { ok: true; value: T } | { ok: false; refusal: ProviderRefusal };

export const providerOk = <T>(value: T): ProviderResult<T> => ({ ok: true, value });
export const providerRefused = <T>(
  type: ProviderRefusalType,
  reason: string,
  retryAfterSeconds?: number,
): ProviderResult<T> => ({ ok: false, refusal: { type, reason, retryAfterSeconds } });

/** Whether a refusal ends the chain. Only GONE does: nothing another provider can ask will change it. */
export function endsChain(refusal: ProviderRefusal): boolean {
  return refusal.type === 'GONE';
}

/**
 * One route to a platform's facts.
 *
 * `priority` orders the chain the same way the existing adapters do - highest first - so a provider added
 * later does not have to be squeezed into a list by hand.
 */
export interface SocialProvider {
  readonly platform: Platform;
  readonly strategy: ProviderStrategy;
  readonly priority: number;
  /** What this provider can answer. A provider that cannot answer a capability is never asked for it. */
  capabilities(): readonly Capability[];
  /** The account behind a handle: identity, counts, the badge. */
  fetchProfile(handle: string): Promise<ProviderResult<NormalizedProfile>>;
  /** The engagement numbers of one coverage's post, which is what a campaign is measured on. */
  fetchCoverageMetrics(handle: string, postUrl: string): Promise<ProviderResult<NormalizedCoverageMetrics>>;
  /**
   * What the post says, for the archive (WORK.md item 27).
   *
   * Optional, and the only optional method here, because a provider that reads numbers may have no route to the
   * text: the two are different endpoints with different costs on every platform we know. A provider that
   * **declares** `POST_CONTENT` must implement it, and the registry refuses the registration otherwise - a
   * declared capability with no method behind it is the one shape that would make an archive job look like it
   * ran while writing nothing.
   */
  fetchPostContent?(handle: string, postUrl: string): Promise<ProviderResult<NormalizedPostContent>>;
}

/**
 * A profile as the platform reports it, in the collector's words.
 *
 * `ratingScore` is deliberately absent: it belongs to a provider that is out of scope today (Google Maps), and
 * a field nothing can fill is a field every reader has to learn to ignore.
 */
export type NormalizedProfile = {
  platform: Platform;
  handle: string;
  displayName: string | null;
  bio: string | null;
  avatarUrl: string | null;
  followers: number | null;
  following: number | null;
  posts: number | null;
  /** The platform's own verification badge. Null when the platform does not report one. */
  verified: boolean | null;
  /** Average views where the platform reports it, else null rather than a number derived from something else. */
  averageViews: number | null;
  fetchedAt: Date;
};

/**
 * What a post says, as the archive keeps it (WORK.md items 26-27).
 *
 * Text and media are a different product from the counts: the counts are what a campaign is judged on, and the
 * archive is the copy that survives the post being deleted. So this carries the caption, the hashtags, the
 * mentions, the links, the media and the two times - and no numbers, because the numbers live in their own
 * reading and a second copy of them here would be a second answer to the same question.
 *
 * Every list is empty rather than null when the post has none: a post with no hashtag and a post whose hashtags
 * nobody could read are different facts, and only the first one belongs here.
 */
export type NormalizedPostContent = {
  platform: Platform;
  postUrl: string;
  /**
   * The platform's own id for the post, when the provider reports one.
   *
   * It is what the archive stores as `platform_post_id`: a second reading of the same post can then ask about an
   * id rather than re-parsing a URL, and a deletion check has something to ask about that survives a link that
   * was shortened or rewritten. Null when the provider does not say, which is not the same as a post with no id.
   */
  postId: string | null;
  /** The caption as published, or null when the post carries no text (an image-only post). */
  caption: string | null;
  hashtags: string[];
  mentions: string[];
  links: string[];
  /** Where the media itself lives, in the order the platform lists it. */
  media: { url: string; type: 'IMAGE' | 'VIDEO' | 'UNKNOWN' }[];
  publishedAt: Date | null;
  fetchedAt: Date;
};

/**
 * Engagement for one post, numbers only.
 *
 * No comment text, no captions, no sentiment: the specification asks for the counts a campaign is judged on,
 * and text is a different product with different storage and different privacy. `ratingScore` is out for the
 * same reason as above.
 */
export type NormalizedCoverageMetrics = {
  platform: Platform;
  postUrl: string;
  views: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  saves: number | null;
  /** The post is gone from the platform: the caller writes the deletion, it does not need a second opinion. */
  fetchedAt: Date;
};
