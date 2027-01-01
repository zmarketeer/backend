import type { Capability, Platform } from '../capabilities.js';
import {
  providerRefused,
  type NormalizedCoverageMetrics,
  type NormalizedProfile,
  type ProviderResult,
  type SocialProvider,
} from './contract.js';

/**
 * The scraper credentials, as the deployment holds them.
 *
 * Present and empty is the state production is in on 1 January 2027: the variable exists in the store with no
 * value, which is a credential nobody has been given rather than a build that cannot use one.
 */
export const SCRAPER_KEYS_ENV = 'SOCIAL_SCRAPER_KEYS';

/** Whether this deployment holds a scraper credential at all. Whitespace is not a key. */
export function scraperKeysPresent(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env[SCRAPER_KEYS_ENV] ?? '').trim() !== '';
}

/**
 * The RapidAPI host as a provider in the collectors' contract - registered, and honest about what it cannot do.
 *
 * The adapter that speaks to the host already exists (`adapters/rapidapi.provider.ts`) and answers PROFILE,
 * POSTS and ENGAGEMENT with the host's own JSON as `unknown`. What does not exist is the step that reads fields
 * out of that JSON: nothing in this repo has ever parsed a response from this host, because no key has ever been
 * configured, so there is no captured response and no fixture to write the mapping against. A parser written
 * now would be a guess with a green tick next to it, and the first real response would contradict it.
 *
 * So this class is deliberately thin, and the shape of it is the point:
 *
 * - It **declares** PROFILE and ENGAGEMENT, so the registry holds a provider for this platform and the console
 *   can say "present, mapping not written" instead of "no provider" - two different states with two different
 *   next steps.
 * - Both methods **refuse `UNSUPPORTED`** with a reason that names which state this is. `UNSUPPORTED` is the
 *   contract's word for "this provider cannot answer this question", so a chain moves on rather than retrying,
 *   and the attempt log carries the reason to whoever reads it next.
 * - It does **not** declare `POST_CONTENT`, and cannot: the host answers a search hit list and a user's post
 *   list, and neither carries what a post says. That is a product fact about this provider, not a gap in the
 *   wiring - `media-archive` has no route through this host with or without a key, and the registry reporting
 *   the archive capability as unconfigured is the correct end state.
 *
 * Engagement carries a second, separate mismatch that is left visible rather than papered over: the contract asks
 * for one post's numbers **by URL**, and the host returns **an account's post list**. Finding one post in that
 * list is a rule nobody has written, and inventing it now would only move the guess from the payload into the
 * traversal. So it refuses too, and says so.
 */
export class RapidApiSocialProvider implements SocialProvider {
  readonly platform: Platform = 'instagram';
  readonly strategy = 'scraper' as const;
  /** Below an official API and above a manual import: a metered scrape, when it can answer at all. */
  readonly priority = 50;

  capabilities(): readonly Capability[] {
    return ['PROFILE', 'ENGAGEMENT'];
  }

  async fetchProfile(_handle: string): Promise<ProviderResult<NormalizedProfile>> {
    return providerRefused(
      'UNSUPPORTED',
      'the profile mapping is not written: no response from this host has ever been captured, so no field of it is read yet. A key and one real response are what turn this from a refusal into a mapping.',
    );
  }

  async fetchCoverageMetrics(_handle: string, _postUrl: string): Promise<ProviderResult<NormalizedCoverageMetrics>> {
    return providerRefused(
      'UNSUPPORTED',
      "per-post metrics are not mapped: the host answers an account's post list and the contract asks for one post by URL, and neither the payload mapping nor the rule for finding that post has been written.",
    );
  }
}
