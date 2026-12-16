import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { AdapterOrchestrator } from './orchestrator.js';
import type { AccountGrant, PostReading, PostRef, PullFailure, PullLimits, SocialPlatform } from './platform.js';
import { PlatformRegistry } from './registry.js';
import { SocialSpendService } from './spend.service.js';

export type PostCollectResult =
  | { platform: SocialPlatform; externalId: string; ok: true; reading: PostReading }
  | { platform: SocialPlatform; externalId: string | null; ok: false; failure: PullFailure };

/**
 * The failures that provably cost nothing, so a reservation made for them goes back.
 *
 * The same set the profile sweep uses. Anything else keeps its reservation: a provider that timed out
 * may still have charged, and the month has to assume it did.
 */
const FREE_FAILURES = new Set(['NOT_CONFIGURED', 'NOT_AUTHORIZED', 'RATE_LIMITED', 'UNSUPPORTED']);

/**
 * Worker B: reads the engagement of the post an influencer submitted as coverage proof.
 *
 * The platform is not an input. The submitted URL is parsed by whichever adapter claims it, so the
 * influencer never picks a platform in a form and a URL from a platform nobody serves fails with the
 * URL named rather than being filed against the wrong platform. The pull itself goes through the
 * orchestrator, so a provider that is out of quota hands the post to the next route for the same
 * platform, and a post that is gone stops the chain instead of being asked for twice.
 *
 * A post read is a metered call like the profile read, and until now it was the one paid call in the
 * product with no ceiling: nothing dispatched it yet, which is exactly why it had to be fixed before
 * something did. It now lives inside the same three rules as the sweep - a reservation written before
 * the call for that call's worst case, the month's spend taken as the larger of the ledger and the
 * provider's own bill, and a bill that cannot be read blocking the call rather than being treated as
 * zero or as the last number seen.
 */
@Injectable()
export class PostCollectorService {
  private readonly logger = new Logger(PostCollectorService.name);

  constructor(
    private readonly orchestrator: AdapterOrchestrator,
    private readonly registry: PlatformRegistry,
    private readonly spend: SocialSpendService,
  ) {}

  /** Which fields a card may draw for this URL, before anything is fetched. */
  fieldsFor(url: string): readonly ('views' | 'likes' | 'comments')[] {
    const match = this.registry.forPostUrl(url);
    return match ? match.adapter.capabilities.postMetricFields : [];
  }

  async collect(url: string, grant: AccountGrant, now: Date = new Date()): Promise<PostCollectResult> {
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

    // Only a metered route needs the ceiling read. A platform read with the influencer's own grant
    // costs nothing per call, so it neither needs a budget nor blocks on one that cannot be read.
    let limits: PullLimits | undefined;
    let reservationId: string | null = null;
    if (adapter.capabilities.metered) {
      const blocked = (code: string, detail: string): PostCollectResult => {
        this.logger.warn(`post read blocked for ${url}: ${detail}`);
        return { ...base, ok: false, failure: { ok: false, code: 'SPEND_BLOCKED', detail: `${code}: ${detail}`, retryable: false } };
      };

      const billed = await this.spend.readBilled(now);
      if (!billed.ok) return blocked('USAGE_UNREADABLE', billed.detail);
      this.spend.logMonthToDate(billed.usd, now);

      if (this.spend.monthlyCapUsd() === null) {
        return blocked('NO_CAP', 'No monthly budget is configured, so no metered call may be made');
      }
      const worstCase = this.spend.worstCaseUsd();
      if (worstCase === null) {
        return blocked('NO_PRICE', 'The cost of one result is not configured, so a call cannot be reserved for');
      }

      // The caps go to the provider as well as into the reservation: a reservation for the worst case
      // is only the worst case if the provider enforces the same figure on the call itself.
      limits = { maxItems: this.spend.maxResultsPerCall(), maxTotalChargeUsd: worstCase };
      const reserved = await this.spend.reserve({ dispatchId: randomUUID(), reservedUsd: worstCase, billedUsd: billed.usd, now });
      if (!reserved.ok) return blocked(reserved.code, reserved.detail);
      reservationId = reserved.id;
    }

    const outcome = await this.orchestrator.run<{ reading: PostReading }>({
      platform: adapter.platform,
      capability: 'postMetrics',
      op: (provider) => provider.fetchPostMetrics(grant, post satisfies PostRef, limits),
    });

    if (reservationId) {
      await this.spend.close(
        reservationId,
        outcome.ok ? 'spent' : FREE_FAILURES.has(outcome.failure.code) ? 'released' : 'unknown',
        outcome.ok ? undefined : outcome.failure.code,
      );
    }

    return outcome.ok ? { ...base, ok: true, reading: outcome.value.reading } : { ...base, ok: false, failure: outcome.failure };
  }
}
