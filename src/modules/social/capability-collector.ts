import { Injectable, Optional } from '@nestjs/common';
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
@Injectable()
export class CapabilityCollector {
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
   * The cached answer, or the first provider that can fill it.
   *
   * A fresh fact returns without asking anyone, which is the whole economy of the thing. When the fact is
   * stale the providers are asked in order, and every refusal is collected rather than thrown, so the
   * failure that reaches the caller names what each provider said instead of only the last one.
   */
  private async read<T>(capability: Capability, platform: Platform, handle: string, freshnessSeconds?: number): Promise<T> {
    const result = await this.facts.readThrough<T>(
      platform,
      handle,
      capability,
      async () => {
        const refusals: string[] = [];
        for (const provider of this.providersFor(capability)) {
          const answer = await this.ask<T>(provider, capability, platform, handle);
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
    return result.payload;
  }

  private async ask<T>(
    provider: CapabilityProvider,
    capability: Capability,
    platform: Platform,
    handle: string,
  ): Promise<{ ok: true; payload: T } | { ok: false; detail: string }> {
    try {
      const answer = await (capability === 'PROFILE'
        ? provider.fetchProfile(handle, platform)
        : capability === 'POSTS'
          ? provider.fetchPosts(handle, platform)
          : provider.fetchEngagement(handle, platform));
      // A provider that returns a typed refusal instead of throwing is the normal case here: the pool's
      // failures are values, not exceptions, so they can be stored next to the row they could not fill.
      const typed = answer as { ok?: boolean; payload?: T; detail?: string; code?: string } | null;
      if (typed && typed.ok === false) return { ok: false, detail: typed.detail ?? typed.code ?? 'refused' };
      return { ok: true, payload: (typed && typed.ok === true ? typed.payload : answer) as T };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }
}
