import { Inject, Injectable } from '@nestjs/common';
import { type PlatformAdapter, type SocialPlatform, UnknownPlatformError } from './platform.js';

/** The adapters this build carries. Adding a platform adds one entry in the module and one file. */
export const SOCIAL_ADAPTERS = 'SOCIAL_ADAPTERS';

/**
 * Resolves adapters by platform, and is the only place that knows how many platforms exist.
 *
 * A platform can be served by more than one provider: the platform's own API, a scraper, a manual
 * import. They are the same platform to every caller and different routes to it, so the registry keeps
 * a chain per platform, ordered by the adapter's own priority. Which one answers is the orchestrator's
 * decision, not a caller's, and no collector names a provider.
 *
 * Both collectors depend on this rather than on a switch statement, so a new platform cannot leave one
 * of them behind: if it is registered, both can read it, and if it is not, the call fails with the
 * platform named instead of quietly reading nothing.
 */
@Injectable()
export class PlatformRegistry {
  private readonly byPlatform: Map<SocialPlatform, PlatformAdapter[]>;

  constructor(@Inject(SOCIAL_ADAPTERS) adapters: PlatformAdapter[]) {
    this.byPlatform = new Map();
    for (const adapter of adapters) {
      const chain = this.byPlatform.get(adapter.platform) ?? [];
      if (chain.some((other) => other.strategy === adapter.strategy)) {
        // Two adapters for one platform under one strategy name are the same route twice: whichever
        // one ran first would answer and the other would never be reached, so it is a wiring mistake.
        throw new Error(`Two social adapters claim the same platform and strategy: ${adapter.platform}/${adapter.strategy}`);
      }
      chain.push(adapter);
      this.byPlatform.set(adapter.platform, chain);
    }
    for (const [platform, chain] of this.byPlatform) {
      // Highest priority first; the strategy name breaks a tie so the order does not depend on the
      // order adapters happened to be constructed in.
      chain.sort((a, b) => b.priority - a.priority || a.strategy.localeCompare(b.strategy));
      this.byPlatform.set(platform, chain);
    }
  }

  /** The provider that answers first for this platform, whether or not it is configured. */
  get(platform: string): PlatformAdapter {
    const chain = this.byPlatform.get(platform as SocialPlatform);
    if (!chain?.length) throw new UnknownPlatformError(platform);
    return chain[0];
  }

  has(platform: string): boolean {
    return this.byPlatform.has(platform as SocialPlatform);
  }

  /** Every provider for a platform, in the order they are tried. Empty when nothing serves it. */
  providers(platform: string): PlatformAdapter[] {
    return [...(this.byPlatform.get(platform as SocialPlatform) ?? [])];
  }

  /** The adapter that claims this URL, or null when none does: a post URL says which platform it is. */
  forPostUrl(url: string): { adapter: PlatformAdapter; post: { externalId: string } } | null {
    for (const adapter of this.all()) {
      const post = adapter.parsePostUrl(url);
      if (post) return { adapter, post };
    }
    return null;
  }

  /** Every adapter this build carries, by platform and then by the order they are tried. */
  all(): PlatformAdapter[] {
    return [...this.byPlatform.keys()]
      .sort((a, b) => a.localeCompare(b))
      .flatMap((platform) => this.byPlatform.get(platform) ?? []);
  }

  /** Only the adapters that can actually run: an unconfigured platform is not swept and not offered. */
  configured(): PlatformAdapter[] {
    return this.all().filter((adapter) => adapter.isConfigured());
  }
}
