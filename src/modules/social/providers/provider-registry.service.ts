import { Inject, Injectable } from '@nestjs/common';
import type { Capability, Platform } from '../capabilities.js';
import type { SocialProvider } from './contract.js';
import { mockRefusalReason, mocksEnabled } from './mock-provider.js';

/** The providers this build carries. Adding one is an entry in the module and one file. */
export const SOCIAL_PROVIDERS = 'SOCIAL_PROVIDERS';

/**
 * Which providers can answer a question, in the order they should be asked (WORK.md item 5).
 *
 * The existing `PlatformRegistry` answers "which adapters serve this platform and in what order". This answers
 * the collector's actual question, which is narrower: *for this capability*, who can answer, and in what order.
 * Keeping them separate is not a second registry for the same thing - a provider can serve a platform and still
 * be unable to fill one of its capabilities, and asking it anyway spends a call to learn that.
 *
 * The registry refuses to start with two providers claiming the same platform, strategy and priority: they are
 * the same route twice, and whichever ran first would answer while the other was never reached.
 */
@Injectable()
export class ProviderRegistryService {
  private readonly byPlatform: Map<Platform, SocialProvider[]>;

  constructor(@Inject(SOCIAL_PROVIDERS) providers: SocialProvider[]) {
    this.byPlatform = new Map();
    for (const provider of providers) {
      // The fence around the fakes (WORK.md item 39). A mock can only exist in a process that asked for one, and
      // never in production: an invented follower count reaching a brand is the failure this whole path exists to
      // stop, and a switch is not an argument for it.
      if (provider.strategy === 'mock' && !mocksEnabled()) {
        throw new Error(`${provider.platform}/mock refused: ${mockRefusalReason()}`);
      }
      const chain = this.byPlatform.get(provider.platform) ?? [];
      const clash = chain.find(
        (other) => other.strategy === provider.strategy && other.priority === provider.priority,
      );
      if (clash) {
        throw new Error(
          `Two providers claim the same platform, strategy and priority: ${provider.platform}/${provider.strategy}/${provider.priority}`,
        );
      }
      // A declared capability with no method behind it is refused here rather than discovered by the archive job
      // that ran and wrote nothing. Only POST_CONTENT is optional in the contract, and this is why.
      if (provider.capabilities().includes('POST_CONTENT') && typeof provider.fetchPostContent !== 'function') {
        throw new Error(
          `${provider.platform}/${provider.strategy} declares POST_CONTENT but does not implement fetchPostContent`,
        );
      }
      chain.push(provider);
      this.byPlatform.set(provider.platform, chain);
    }
    for (const [platform, chain] of this.byPlatform) {
      // Highest priority first; the strategy name breaks a tie so the order never depends on construction order.
      chain.sort((a, b) => b.priority - a.priority || a.strategy.localeCompare(b.strategy));
      this.byPlatform.set(platform, chain);
    }
  }

  /**
   * The providers that can fill this capability for this platform, in the order to try them.
   *
   * Empty means nobody serves it - which the caller must treat as "no route", not as "no data": a campaign with
   * no numbers because the platform has no provider is a different fact from a campaign with no numbers because
   * the account has none, and only one of them is about the influencer.
   */
  providersFor(platform: Platform, capability: Capability): SocialProvider[] {
    return (this.byPlatform.get(platform) ?? []).filter((provider) => provider.capabilities().includes(capability));
  }

  /** Every provider for a platform, in priority order, whether or not it fills a given capability. */
  all(platform: Platform): SocialProvider[] {
    return [...(this.byPlatform.get(platform) ?? [])];
  }

  /** The platforms this build can reach at all. */
  platforms(): Platform[] {
    return [...this.byPlatform.keys()].sort((a, b) => a.localeCompare(b));
  }
}
