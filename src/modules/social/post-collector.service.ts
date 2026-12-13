import { Injectable } from '@nestjs/common';
import { AdapterOrchestrator } from './orchestrator.js';
import type { AccountGrant, PostReading, PostRef, PullFailure, SocialPlatform } from './platform.js';
import { PlatformRegistry } from './registry.js';

export type PostCollectResult =
  | { platform: SocialPlatform; externalId: string; ok: true; reading: PostReading }
  | { platform: SocialPlatform; externalId: string | null; ok: false; failure: PullFailure };

/**
 * Worker B: reads the engagement of the post an influencer submitted as coverage proof.
 *
 * The platform is not an input. The submitted URL is parsed by whichever adapter claims it, so the
 * influencer never picks a platform in a form and a URL from a platform nobody serves fails with the
 * URL named rather than being filed against the wrong platform. The pull itself goes through the
 * orchestrator, so a provider that is out of quota hands the post to the next route for the same
 * platform, and a post that is gone stops the chain instead of being asked for twice.
 */
@Injectable()
export class PostCollectorService {
  constructor(private readonly orchestrator: AdapterOrchestrator, private readonly registry: PlatformRegistry) {}

  /** Which fields a card may draw for this URL, before anything is fetched. */
  fieldsFor(url: string): readonly ('views' | 'likes' | 'comments')[] {
    const match = this.registry.forPostUrl(url);
    return match ? match.adapter.capabilities.postMetricFields : [];
  }

  async collect(url: string, grant: AccountGrant): Promise<PostCollectResult> {
    const match = this.registry.forPostUrl(url);
    if (!match) {
      return {
        platform: grant.platform,
        externalId: null,
        ok: false,
        failure: {
          ok: false,
          code: 'UNSUPPORTED',
          detail: `No registered platform claims the post URL ${url}`,
          retryable: false,
        },
      };
    }
    const { adapter, post } = match;
    const base = { platform: adapter.platform, externalId: post.externalId };
    const outcome = await this.orchestrator.run<{ reading: PostReading }>({
      platform: adapter.platform,
      capability: 'postMetrics',
      op: (provider) => provider.fetchPostMetrics(grant, post satisfies PostRef),
    });
    return outcome.ok
      ? { ...base, ok: true, reading: outcome.value.reading }
      : { ...base, ok: false, failure: outcome.failure };
  }

}
