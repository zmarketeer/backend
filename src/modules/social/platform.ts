/**
 * The port every social platform is plugged into.
 *
 * Two collectors run behind this boundary: one reads an influencer's account performance, the other
 * reads the engagement of the posts they publish for a campaign. Neither knows which platform it is
 * talking to. A new platform is a new adapter file registered once, not an edit to either collector,
 * which is what keeps the cost of the fourth platform the same as the cost of the second.
 *
 * The contract is deliberately narrow, and everything an adapter can refuse is expressed in the types
 * rather than thrown as a surprise: a platform that cannot serve post metrics says so in
 * `capabilities`, so a screen can hide the field instead of drawing a dash that never fills, and a
 * pull that fails returns a typed failure with the platform's own reason instead of an exception the
 * collector would have to guess about.
 */

/** The platforms this product knows. The adapter registry is keyed by these. */
export type SocialPlatform = 'YOUTUBE' | 'INSTAGRAM' | 'FACEBOOK' | 'TIKTOK' | 'X' | 'SNAPCHAT';

/** What a grant is allowed to read. A capability is a promise, so a false one hides a field. */
export type AdapterCapabilities = {
  accountMetrics: boolean;
  postMetrics: boolean;
  postMetricFields: readonly ('views' | 'likes' | 'comments')[];
  oauth: boolean;
  /**
   * Whether every read through this route is billed per result.
   *
   * A platform's own API answers under the influencer's grant and costs nothing per call; a scraper
   * provider meters each result. The difference decides whether a read has to be reserved for out of a
   * monthly ceiling before it is made, so it is a declared fact about the route rather than something
   * the sweep infers from a provider's name. Absent means free, which is the safe reading only because
   * a route that costs money and forgets to say so also never reserves - the sweep treats an unclaimed
   * route as free and the adapter's own provider cap still bounds it.
   */
  metered?: boolean;
};

/**
 * The provider's own caps for one call, in the provider's own units.
 *
 * They are handed to the adapter so the ceiling is enforced by the party doing the charging, not only
 * by us: a run that goes wrong cannot cost more than what was reserved for it even if our own code is
 * the thing that went wrong.
 */
export type PullLimits = {
  /** The most results this call may be charged for. */
  maxItems: number;
  /** The most this call may cost in total, in USD. */
  maxTotalChargeUsd: number;
};

/** The tokens and identity one influencer's grant carries. Secrets never leave the service layer. */
export type AccountGrant = {
  platform: SocialPlatform;
  externalAccountId: string;
  handle: string;
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date | null;
  scopes: readonly string[];
};

/** One day of an account's own numbers. Null is a reading the platform did not publish, never a zero. */
export type AccountReading = {
  followers: number | null;
  /**
   * The account's own avatar as the platform publishes it. Null when the platform has none or the
   * account was never read: a card falls back to initials, and a placeholder URL would be a picture
   * of nobody. This is the only image this product draws for a person, and the platform owns it.
   */
  avatarUrl: string | null;
  avgViews: number | null;
  avgLikes: number | null;
  avgComments: number | null;
};

/** One post's numbers. A field the platform does not publish stays null, not zero. */
export type PostReading = {
  views: number | null;
  likes: number | null;
  comments: number | null;
  canonicalUrl: string;
  publishedAt: Date | null;
};

/** A post as a platform identifies it, parsed from the URL the influencer submitted. */
export type PostRef = { externalId: string };

/**
 * Why a pull produced no numbers. The collector stores this next to the row it could not fill, so the
 * card can say what happened instead of showing a dash with no reason.
 */
export type PullFailure = {
  ok: false;
  code:
    | 'NOT_CONFIGURED'
    | 'NOT_AUTHORIZED'
    | 'TOKEN_EXPIRED'
    | 'POST_NOT_FOUND'
    | 'UNSUPPORTED'
    | 'RATE_LIMITED'
    | 'PLATFORM_ERROR'
    /** Refused before the provider was called: the month's money could not be accounted for. */
    | 'SPEND_BLOCKED';
  detail: string;
  retryable: boolean;
};

/**
 * Where a reading came from: which route answered, when, and the provider's own item.
 *
 * A stored number has to be traceable back to the answer that produced it. When a card says eight
 * thousand followers, this is what lets somebody see the run it came from and the raw item behind it,
 * and it is also how a failure is told apart from a zero: no provenance means nothing was measured.
 */
export type PullProvenance = {
  strategy: string;
  fetchedAt: Date;
  raw: unknown;
  /** The pool the read was spent from, when a metered provider answered it. A label, never a counter. */
  pool?: string;
  /** How many items came back, so a pool's statistics can say what its calls bought. */
  items?: number;
  /** The scraping account that paid for the read: the unit the provider bills and the ceilings belong to. */
  scrapingAccountId?: string;
  /**
   * How long the provider took to answer, in milliseconds, as the scraper measured it. Absent on a read that
   * did not go through a metered provider - a platform answered directly has no provider latency to report.
   */
  durationMs?: number;
};

export type PullResult<T> = ({ ok: true; provenance?: PullProvenance } & T) | PullFailure;

/**
 * The adapter contract. Every method is per-platform, and none of them may reach for another
 * platform's state: the collector passes the grant in, so an adapter cannot decide whose data it reads.
 */
export interface PlatformAdapter {
  readonly platform: SocialPlatform;
  /** Which route this adapter takes to the platform's numbers. Two providers for one platform differ here. */
  readonly strategy: AdapterStrategy;
  /**
   * Where this adapter sits in its platform's chain. Higher runs first: an official API outranks a
   * scraper, and the orchestrator walks the rest in order. Ties are broken by strategy name so the
   * order is a fact, not an accident of registration.
   */
  readonly priority: number;
  readonly capabilities: AdapterCapabilities;
  isConfigured(): boolean;
  authorizeUrl(input: { state: string; redirectUri: string }): string;
  exchangeCode(input: { code: string; redirectUri: string }): Promise<PullResult<{ grant: AccountGrant }>>;
  refresh(grant: AccountGrant): Promise<PullResult<{ grant: AccountGrant }>>;
  fetchAccountMetrics(grant: AccountGrant, limits?: PullLimits): Promise<PullResult<{ reading: AccountReading }>>;
  fetchPostMetrics(grant: AccountGrant, post: PostRef, limits?: PullLimits): Promise<PullResult<{ reading: PostReading }>>;
  parsePostUrl(url: string): PostRef | null;
}

/**
 * How an adapter gets its numbers: the platform's own API, a scraper provider, a manual import. It is
 * free text rather than a closed union on purpose - a new way of reading a platform is a name, not a
 * change to this type - and it is what a refusal is reported against, so "which route failed" is a
 * value and not a sentence somebody has to parse.
 */
export type AdapterStrategy = string;

/**
 * What a refusal means for the next provider in the chain.
 *
 * TRANSIENT: this provider could not answer now (quota, token, a bad minute). Another provider may.
 * UNSUPPORTED: this provider will never answer for this platform or capability. Another may.
 * GONE: the thing being read does not exist any more. No other provider can find it either, and
 * asking a second one only spends quota to learn the same thing - so the chain stops dead.
 */
export type Refusal = 'TRANSIENT' | 'UNSUPPORTED' | 'GONE';

/** Which of the three a typed pull failure is. The mapping lives here, next to the codes it maps. */
export function refusalOf(failure: PullFailure): Refusal {
  switch (failure.code) {
    case 'POST_NOT_FOUND':
    case 'NOT_AUTHORIZED':
      // The post is not there, or the platform will not show it to this grant: both are answers about
      // the thing itself, not about the moment, so a second provider is not asked.
      return 'GONE';
    case 'UNSUPPORTED':
    case 'NOT_CONFIGURED':
      return 'UNSUPPORTED';
    case 'TOKEN_EXPIRED':
    case 'RATE_LIMITED':
    case 'PLATFORM_ERROR':
      return 'TRANSIENT';
    case 'SPEND_BLOCKED':
      // The call never reached a provider, so no provider can be blamed or asked next: the month's
      // money could not be accounted for, and asking the next route would spend without a ceiling too.
      return 'GONE';
  }
}

/** Raised when something asks for a platform no adapter serves. Named, never silently null. */
export class UnknownPlatformError extends Error {
  constructor(readonly platform: string) {
    super(`No social adapter is registered for platform ${platform}`);
    this.name = 'UnknownPlatformError';
  }
}
