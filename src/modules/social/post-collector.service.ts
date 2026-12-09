import { Injectable } from '@nestjs/common';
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
 * URL named rather than being filed against the wrong platform. Like worker A, this holds no
 * per-platform branch: a new adapter is served here the moment it is registered.
 */
@Injectable()
export class PostCollectorService {
  constructor(private readonly registry: PlatformRegistry) {}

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
    if (!adapter.capabilities.postMetrics) {
      return {
        ...base,
        ok: false,
        failure: {
          ok: false,
          code: 'UNSUPPORTED',
          detail: `${adapter.platform} does not publish post metrics this product can read`,
          retryable: false,
        },
      };
    }
    if (!adapter.isConfigured()) {
      return {
        ...base,
        ok: false,
        failure: {
          ok: false,
          code: 'NOT_CONFIGURED',
          detail: `${adapter.platform} is not configured on this deployment`,
          retryable: false,
        },
      };
    }
    const result = await adapter.fetchPostMetrics(grant, post satisfies PostRef);
    return result.ok ? { ...base, ok: true, reading: result.reading } : { ...base, ok: false, failure: result };
  }
}
