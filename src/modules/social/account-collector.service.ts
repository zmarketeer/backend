import { Injectable } from '@nestjs/common';
import type { AccountGrant, AccountReading, PullFailure, SocialPlatform } from './platform.js';
import { PlatformRegistry } from './registry.js';

export type AccountCollectResult =
  | { platform: SocialPlatform; handle: string; ok: true; reading: AccountReading }
  | { platform: SocialPlatform; handle: string; ok: false; failure: PullFailure };

/**
 * Worker A: reads each influencer's own account numbers.
 *
 * It holds no per-platform knowledge. The platform arrives on the grant, the registry hands back the
 * adapter, and whatever the adapter says is passed through with the platform attached so the caller
 * can store a reason next to a row it could not fill. A platform that does not serve account metrics
 * is refused here, before any network call, on the strength of its declared capabilities.
 */
@Injectable()
export class AccountCollectorService {
  constructor(private readonly registry: PlatformRegistry) {}

  async collect(grant: AccountGrant): Promise<AccountCollectResult> {
    const base = { platform: grant.platform, handle: grant.handle };
    // An adapter that throws is one account's failure, not the sweep's: the platform is named and the
    // reason kept, exactly as a typed refusal would be.
    let adapter;
    try {
      adapter = this.registry.get(grant.platform);
    } catch (error) {
      return {
        ...base,
        ok: false,
        failure: {
          ok: false,
          code: 'UNSUPPORTED',
          detail: error instanceof Error ? error.message : String(error),
          retryable: false,
        },
      };
    }
    if (!adapter.capabilities.accountMetrics) {
      return {
        ...base,
        ok: false,
        failure: {
          ok: false,
          code: 'UNSUPPORTED',
          detail: `${grant.platform} does not publish account metrics this product can read`,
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
          detail: `${grant.platform} is not configured on this deployment`,
          retryable: false,
        },
      };
    }
    try {
      const result = await adapter.fetchAccountMetrics(grant);
      return result.ok ? { ...base, ok: true, reading: result.reading } : { ...base, ok: false, failure: result };
    } catch (error) {
      return {
        ...base,
        ok: false,
        failure: { ok: false, code: 'PLATFORM_ERROR', detail: error instanceof Error ? error.message : String(error), retryable: true },
      };
    }
  }

  /**
   * One grant failing never stops the sweep: every grant gets its own result, so a single expired token
   * cannot blank a whole campaign's numbers.
   */
  async collectAll(grants: AccountGrant[]): Promise<AccountCollectResult[]> {
    const results: AccountCollectResult[] = [];
    for (const grant of grants) results.push(await this.collect(grant));
    return results;
  }

  /** The platforms this deployment can actually sweep, for a status screen. */
  sweepable(): SocialPlatform[] {
    return this.registry
      .configured()
      .filter((adapter) => adapter.capabilities.accountMetrics)
      .map((adapter) => adapter.platform);
  }
}
