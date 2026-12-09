import { Inject, Injectable } from '@nestjs/common';
import { type PlatformAdapter, type SocialPlatform, UnknownPlatformError } from './platform.js';

/** The adapters this build carries. Adding a platform adds one entry in the module and one file. */
export const SOCIAL_ADAPTERS = 'SOCIAL_ADAPTERS';

/**
 * Resolves an adapter by platform, and is the only place that knows how many platforms exist.
 *
 * Both collectors depend on this rather than on a switch statement, so a new platform cannot leave one
 * of them behind: if it is registered, both can read it, and if it is not, the call fails with the
 * platform named instead of quietly reading nothing.
 */
@Injectable()
export class PlatformRegistry {
  private readonly byPlatform: Map<SocialPlatform, PlatformAdapter>;

  constructor(@Inject(SOCIAL_ADAPTERS) adapters: PlatformAdapter[]) {
    this.byPlatform = new Map(adapters.map((adapter) => [adapter.platform, adapter]));
    if (adapters.length !== this.byPlatform.size) throw new Error('Two social adapters claim the same platform');
  }

  get(platform: string): PlatformAdapter {
    const adapter = this.byPlatform.get(platform as SocialPlatform);
    if (!adapter) throw new UnknownPlatformError(platform);
    return adapter;
  }

  has(platform: string): boolean {
    return this.byPlatform.has(platform as SocialPlatform);
  }

  /** The adapter that claims this URL, or null when none does: a post URL says which platform it is. */
  forPostUrl(url: string): { adapter: PlatformAdapter; post: { externalId: string } } | null {
    for (const adapter of this.byPlatform.values()) {
      const post = adapter.parsePostUrl(url);
      if (post) return { adapter, post };
    }
    return null;
  }

  all(): PlatformAdapter[] {
    return [...this.byPlatform.values()].sort((a, b) => a.platform.localeCompare(b.platform));
  }

  /** Only the adapters that can actually run: an unconfigured platform is not swept and not offered. */
  configured(): PlatformAdapter[] {
    return this.all().filter((adapter) => adapter.isConfigured());
  }
}
