import { Injectable } from '@nestjs/common';
import { AdapterOrchestrator } from './orchestrator.js';
import type { AccountGrant, AccountReading, PullFailure, PullLimits, PullProvenance, SocialPlatform } from './platform.js';
import { PlatformRegistry } from './registry.js';

export type AccountCollectResult =
  | { platform: SocialPlatform; handle: string; ok: true; reading: AccountReading; provenance?: PullProvenance }
  | { platform: SocialPlatform; handle: string; ok: false; failure: PullFailure };

/**
 * Worker A: reads each influencer's own account numbers.
 *
 * It holds no per-platform knowledge and no per-provider knowledge either: the platform arrives on the
 * grant, the orchestrator walks that platform's providers in priority order, and whatever the chain
 * decides is passed through with the platform attached so the caller can store a reason next to a row
 * it could not fill. A platform that does not serve account metrics is refused before any network call,
 * on the strength of its adapters' declared capabilities.
 */
@Injectable()
export class AccountCollectorService {
  constructor(private readonly orchestrator: AdapterOrchestrator, private readonly registry: PlatformRegistry) {}

  async collect(grant: AccountGrant, limits?: PullLimits): Promise<AccountCollectResult> {
    const base = { platform: grant.platform, handle: grant.handle };
    const outcome = await this.orchestrator.run<{ reading: AccountReading; provenance?: PullProvenance }>({
      platform: grant.platform,
      capability: 'accountMetrics',
      op: (adapter) => adapter.fetchAccountMetrics(grant, limits),
    });
    return outcome.ok
      ? { ...base, ok: true, reading: outcome.value.reading, provenance: outcome.value.provenance }
      : { ...base, ok: false, failure: outcome.failure };
  }

  /**
   * One grant failing never stops the sweep: every grant gets its own result, so a single expired token
   * cannot blank a whole campaign's numbers.
   */
  async collectAll(grants: AccountGrant[], limits?: PullLimits): Promise<AccountCollectResult[]> {
    const results: AccountCollectResult[] = [];
    for (const grant of grants) results.push(await this.collect(grant, limits));
    return results;
  }

  /**
   * Whether reading this platform costs money per result on this deployment.
   *
   * It is asked of the adapters rather than of a list of platform names, so a platform that gains a
   * metered route is metered the moment that route is registered, and a free platform is never blocked
   * by a ceiling that has nothing to do with it.
   */
  metered(platform: SocialPlatform): boolean {
    return this.registry
      .providers(platform)
      .some((adapter) => adapter.capabilities.metered === true && adapter.isConfigured());
  }

  /** The platforms this deployment can actually sweep, for a status screen. */
  sweepable(): SocialPlatform[] {
    return this.registry
      .configured()
      .filter((adapter) => adapter.capabilities.accountMetrics)
      .map((adapter) => adapter.platform);
  }
}
