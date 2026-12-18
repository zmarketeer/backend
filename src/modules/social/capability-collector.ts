import { Injectable, Logger, Optional } from '@nestjs/common';
import { SocialFactsService } from './social-facts.service.js';
import type { Capability, CapabilityProvider, Platform } from './capabilities.js';

/**
 * The one door a collector uses to learn something about an account.
 *
 * It asks for a capability, not a provider. Which provider answers is a registration, so a second one
 * (Apify, or anything else) fills the same capabilities without the collector changing a line - and
 * because the answer is stored in `social_facts` before it is returned, a fact learned through one
 * provider is never bought again through another.
 *
 * A provider that cannot answer is not asked, and a provider that fails does not stop the next one from
 * being asked: the order is the registration order, and the first success wins.
 */
/** What one run got, what it could not get, and what it cost. The line the log writes, as data. */
export type CapabilityRun = {
  platform: Platform;
  handle: string;
  facts: Partial<Record<Capability, unknown>>;
  filled: Capability[];
  missing: { capability: Capability; detail: string }[];
  requestsSpent: number;
};

@Injectable()
export class CapabilityCollector {
  private readonly logger = new Logger(CapabilityCollector.name);
  private readonly providers: CapabilityProvider[] = [];

  constructor(
    private readonly facts: SocialFactsService,
    @Optional() providers: CapabilityProvider[] = [],
  ) {
    for (const provider of providers) this.register(provider);
  }

  /** Adds a provider. Called from the module wiring, and from a test that wants a second one. */
  register(provider: CapabilityProvider): void {
    if (!this.providers.some((existing) => existing.name === provider.name)) this.providers.push(provider);
  }

  /** Which providers claim a capability, in the order they would be asked. */
  providersFor(capability: Capability): CapabilityProvider[] {
    return this.providers.filter((provider) => provider.capabilities().includes(capability));
  }

  profile<T>(platform: Platform, handle: string, freshnessSeconds?: number): Promise<T> {
    return this.read<T>('PROFILE', platform, handle, freshnessSeconds);
  }

  posts<T>(platform: Platform, handle: string, freshnessSeconds?: number): Promise<T> {
    return this.read<T>('POSTS', platform, handle, freshnessSeconds);
  }

  engagement<T>(platform: Platform, handle: string, freshnessSeconds?: number): Promise<T> {
    return this.read<T>('ENGAGEMENT', platform, handle, freshnessSeconds);
  }

  /**
   * Everything known about one account in one pass, and an honest account of what is missing.
   *
   * A gap in one capability must never cost the facts that were already paid for: if no subscription can
   * fill engagement, the run keeps the profile and the posts and records the gap, rather than failing the
   * whole handle. That is the difference between a collector that degrades and one that stops.
   */
  async collect(
    platform: Platform,
    handle: string,
    options: { capabilities?: Capability[]; freshnessSeconds?: number } = {},
  ): Promise<CapabilityRun> {
    const wanted = options.capabilities ?? (['PROFILE', 'POSTS', 'ENGAGEMENT'] as Capability[]);
    const run: CapabilityRun = { platform, handle, facts: {}, filled: [], missing: [], requestsSpent: 0 };

    for (const capability of wanted) {
      const before = run.requestsSpent;
      try {
        const { payload, requestsSpent } = await this.readWithCost(capability, platform, handle, options.freshnessSeconds);
        run.facts[capability] = payload;
        run.filled.push(capability);
        run.requestsSpent = before + requestsSpent;
      } catch (error) {
        run.missing.push({ capability, detail: error instanceof Error ? error.message : String(error) });
      }
    }

    // The one line that tells an operator whether the pool is working or quietly failing over. A run that
    // filled nothing and spent nothing is a cache hit; one that filled nothing and spent requests is a pool
    // spending quota on refusals, and those two look identical without this.
    this.logger.log(
      `social collect ${platform}/${handle}: filled ${run.filled.join(',') || 'none'}; ` +
        `missing ${run.missing.map((gap) => `${gap.capability} (${gap.detail})`).join(', ') || 'none'}; ` +
        `${run.requestsSpent} request${run.requestsSpent === 1 ? '' : 's'} spent`,
    );
    return run;
  }

  /**
   * The cached answer, or the first provider that can fill it.
   *
   * A fresh fact returns without asking anyone, which is the whole economy of the thing. When the fact is
   * stale the providers are asked in order, and every refusal is collected rather than thrown, so the
   * failure that reaches the caller names what each provider said instead of only the last one.
   */
  private async read<T>(capability: Capability, platform: Platform, handle: string, freshnessSeconds?: number): Promise<T> {
    const { payload } = await this.readWithCost<T>(capability, platform, handle, freshnessSeconds);
    return payload;
  }

  /** The same read, plus what it cost, so a run can report its spend without guessing. */
  private async readWithCost<T>(
    capability: Capability,
    platform: Platform,
    handle: string,
    freshnessSeconds?: number,
  ): Promise<{ payload: T; requestsSpent: number }> {
    let requestsSpent = 0;
    const result = await this.facts.readThrough<T>(
      platform,
      handle,
      capability,
      async () => {
        const refusals: string[] = [];
        for (const provider of this.providersFor(capability)) {
          const answer = await this.ask<T>(provider, capability, platform, handle);
          requestsSpent += answer.requestsSpent;
          if (answer.ok) return answer.payload;
          refusals.push(`${provider.name}: ${answer.detail}`);
        }
        throw new Error(
          refusals.length === 0
            ? `No provider can fill ${capability} for ${platform}`
            : `No provider could fill ${capability} for ${platform}: ${refusals.join('; ')}`,
        );
      },
      { freshnessSeconds },
    );
    return { payload: result.payload, requestsSpent };
  }

  private async ask<T>(
    provider: CapabilityProvider,
    capability: Capability,
    platform: Platform,
    handle: string,
  ): Promise<{ ok: true; payload: T; requestsSpent: number } | { ok: false; detail: string; requestsSpent: number }> {
    try {
      const answer = await (capability === 'PROFILE'
        ? provider.fetchProfile(handle, platform)
        : capability === 'POSTS'
          ? provider.fetchPosts(handle, platform)
          : provider.fetchEngagement(handle, platform));
      // A provider that returns a typed refusal instead of throwing is the normal case here: the pool's
      // failures are values, not exceptions, so they can be stored next to the row they could not fill.
      const typed = answer as { ok?: boolean; payload?: T; detail?: string; code?: string; requestsSpent?: number } | null;
      const spent = typed?.requestsSpent ?? 0;
      if (typed && typed.ok === false) return { ok: false, detail: typed.detail ?? typed.code ?? 'refused', requestsSpent: spent };
      return { ok: true, payload: (typed && typed.ok === true ? typed.payload : answer) as T, requestsSpent: spent };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error), requestsSpent: 0 };
    }
  }
}
