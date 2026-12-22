/**
 * What the social collectors can ask for, in the collector's words rather than a provider's.
 *
 * The pool and the cache are both keyed by this vocabulary, and neither knows which endpoint answers it.
 * That is the whole point: whether engagement arrives inside the posts response or needs a call of its own
 * is a property of the provider behind the adapter, so it changes a cost, not a schema.
 */
export type Capability = 'PROFILE' | 'POSTS' | 'ENGAGEMENT' | 'POST_CONTENT';

export const CAPABILITIES: readonly Capability[] = ['PROFILE', 'POSTS', 'ENGAGEMENT', 'POST_CONTENT'];

export function isCapability(value: string): value is Capability {
  return (CAPABILITIES as readonly string[]).includes(value);
}

/** What a handle is on: the platform keys the fact, so the same handle on two platforms is two facts. */
export type Platform = string;

/**
 * A provider of facts, as the collector sees it.
 *
 * The interface sits here, beside the collector, rather than next to the RapidAPI code: the collector
 * depends on the capability, and the provider depends on this file. A second provider is registered
 * against it, so nothing that reads a fact has to learn which one answered - and the cache above it means
 * a fact learned through one is not bought again through the other.
 */
export interface CapabilityProvider {
  /** The provider's name, as it appears on a subscription row and in a fact's provenance. */
  readonly name: string;
  /** Which capabilities this provider can fill. A provider that cannot answer is not asked. */
  capabilities(): readonly Capability[];
  fetchProfile(handle: string, platform: Platform): Promise<unknown>;
  fetchPosts(handle: string, platform: Platform): Promise<unknown>;
  fetchEngagement(handle: string, platform: Platform): Promise<unknown>;
}

/** How long a fact of each kind is worth believing, when the caller does not say. */
export const DEFAULT_FRESHNESS_SECONDS: Record<Capability, number> = {
  // A bio, a display name and an account type change rarely; the count beside them is the reason this is
  // measured in days rather than weeks.
  PROFILE: 24 * 60 * 60,
  // Posts are the thing a campaign is measured on, and a week-old list misses the post that was launched
  // yesterday.
  POSTS: 12 * 60 * 60,
  // Engagement is derived from the posts it sits on, so it can never be fresher than they are.
  ENGAGEMENT: 12 * 60 * 60,
  // What a post says: its caption, hashtags, mentions, links, media and when it was published. It is written
  // once at publication and does not change, so a copy is worth believing for a week - the numbers beside it
  // are a different capability with a shorter clock.
  POST_CONTENT: 7 * 24 * 60 * 60,
};
