import { Injectable } from '@nestjs/common';
import type { Capability, Platform } from '../capabilities.js';
import { walkChain, type ChainOutcome } from './chain.js';
import type { NormalizedCoverageMetrics, NormalizedPostContent, NormalizedProfile, ProviderResult } from './contract.js';
import { ProviderRegistryService } from './provider-registry.service.js';

/**
 * The collector's door to a platform's facts (WORK.md items 13-16).
 *
 * It resolves the chain from the registry and walks it through `walkChain`, so the rule about how far down the
 * chain to go lives in one place rather than in each caller. A collector asks for a profile or a coverage's
 * metrics and learns which route served it and what the routes before it said.
 */
@Injectable()
export class ProviderOrchestrator {
  constructor(private readonly registry: ProviderRegistryService) {}

  profile(platform: Platform, handle: string): Promise<ChainOutcome<NormalizedProfile>> {
    return walkChain<NormalizedProfile>({
      platform,
      capability: 'PROFILE',
      providers: this.registry.providersFor(platform, 'PROFILE'),
      call: (provider) => provider.fetchProfile(handle),
    });
  }

  coverageMetrics(platform: Platform, handle: string, postUrl: string): Promise<ChainOutcome<NormalizedCoverageMetrics>> {
    return walkChain<NormalizedCoverageMetrics>({
      platform,
      capability: 'ENGAGEMENT',
      providers: this.registry.providersFor(platform, 'ENGAGEMENT'),
      call: (provider) => provider.fetchCoverageMetrics(handle, postUrl),
    });
  }

  /**
   * What the post says, for the archive (WORK.md items 26-27).
   *
   * The same chain and the same rule as the numbers: a provider that cannot read this post's text is skipped, and a
   * 404 stops the chain because the post is gone rather than unreadable. The registry has already refused any
   * provider that declares this capability without implementing it, so the call below cannot land on a hole.
   */
  postContent(platform: Platform, handle: string, postUrl: string): Promise<ChainOutcome<NormalizedPostContent>> {
    return walkChain<NormalizedPostContent>({
      platform,
      capability: 'POST_CONTENT',
      providers: this.registry.providersFor(platform, 'POST_CONTENT'),
      call: (provider) => provider.fetchPostContent!(handle, postUrl),
    });
  }

  /** For a caller that brings its own call: the same chain, the same rule. */
  run<T>(input: { platform: Platform; capability: Capability; call: (provider: Parameters<typeof walkChain<T>>[0]['call'] extends (p: infer P) => unknown ? P : never) => Promise<ProviderResult<T>> }) {
    return walkChain<T>({
      platform: input.platform,
      capability: input.capability,
      providers: this.registry.providersFor(input.platform, input.capability),
      call: input.call,
    });
  }
}
