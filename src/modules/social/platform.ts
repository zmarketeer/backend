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
  code: 'NOT_CONFIGURED' | 'NOT_AUTHORIZED' | 'TOKEN_EXPIRED' | 'POST_NOT_FOUND' | 'UNSUPPORTED' | 'RATE_LIMITED' | 'PLATFORM_ERROR';
  detail: string;
  retryable: boolean;
};

export type PullResult<T> = ({ ok: true } & T) | PullFailure;

/**
 * The adapter contract. Every method is per-platform, and none of them may reach for another
 * platform's state: the collector passes the grant in, so an adapter cannot decide whose data it reads.
 */
export interface PlatformAdapter {
  readonly platform: SocialPlatform;
  readonly capabilities: AdapterCapabilities;
  isConfigured(): boolean;
  authorizeUrl(input: { state: string; redirectUri: string }): string;
  exchangeCode(input: { code: string; redirectUri: string }): Promise<PullResult<{ grant: AccountGrant }>>;
  refresh(grant: AccountGrant): Promise<PullResult<{ grant: AccountGrant }>>;
  fetchAccountMetrics(grant: AccountGrant): Promise<PullResult<{ reading: AccountReading }>>;
  fetchPostMetrics(grant: AccountGrant, post: PostRef): Promise<PullResult<{ reading: PostReading }>>;
  parsePostUrl(url: string): PostRef | null;
}

/** Raised when something asks for a platform no adapter serves. Named, never silently null. */
export class UnknownPlatformError extends Error {
  constructor(readonly platform: string) {
    super(`No social adapter is registered for platform ${platform}`);
    this.name = 'UnknownPlatformError';
  }
}
