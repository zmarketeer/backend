import type { Capability, CapabilityProvider, Platform } from '../capabilities.js';
import type { ProviderRefusal, SocialProvider } from './contract.js';

/**
 * One registration, two ports - and only where the two really are the same question.
 *
 * The module already carried a facts port (`CapabilityProvider`, behind `CapabilityCollector` and the
 * `SocialFactsService` cache) when the spec's provider contract landed in #540. Reading both closely, they are
 * not the same job: the collector asks *about an account* (its profile, its posts, its engagement) and caches the
 * answer per handle; the spec's provider answers *about a coverage* (one post's metrics) and is walked as a chain.
 * The overlap is one capability - PROFILE - and forcing the rest together would either drop the account's post
 * list or invent a post URL for an account-level read.
 *
 * So this is an adapter rather than a merge, which is the option that keeps both questions answerable:
 *
 * - PROFILE is served, because a profile is a profile whichever door asked for it;
 * - POSTS and ENGAGEMENT are **not** declared, with the reason in the refusal, because a provider that answers
 *   per post cannot answer for an account. A collector that asked would get a value that says why, not a silent
 *   empty list.
 *
 * A provider is registered once - `registerProvider` - and from then on both the chain and the facts cache reach
 * it. That is the property the test pins: one registration, both ports, no second copy of the provider.
 */
export function asCapabilityProvider(provider: SocialProvider): CapabilityProvider {
  return {
    // Named by platform and strategy, which is what identifies a provider on a subscription row and in a fact's
    // provenance. Two providers for one platform differ by strategy, so the name stays unique.
    name: `${provider.platform}:${provider.strategy}`,
    capabilities: (): readonly Capability[] => provider.capabilities().filter((capability) => capability === 'PROFILE'),
    fetchProfile: async (handle: string, _platform: Platform) => {
      const answer = await provider.fetchProfile(handle);
      return answer.ok ? answer.value : refusalValue(answer.refusal);
    },
    fetchPosts: async () => unsupported('an account-level post list is not something a coverage provider answers'),
    fetchEngagement: async () => unsupported('engagement is read per post through the chain, not per account'),
  };
}

/** Registers a provider with the facts collector through the adapter above. */
export function registerProvider(
  collector: { register: (provider: CapabilityProvider) => void },
  provider: SocialProvider,
): void {
  collector.register(asCapabilityProvider(provider));
}

/**
 * A refusal as the collector's value shape. The collector stores the detail beside the row it could not fill, so
 * the provider's own words survive to the log and the screen rather than becoming a generic failure.
 */
function refusalValue(refusal: ProviderRefusal): { ok: false; detail: string; code: string } {
  return { ok: false, detail: refusal.reason, code: refusal.type };
}

function unsupported(detail: string): { ok: false; detail: string; code: string } {
  return { ok: false, detail, code: 'UNSUPPORTED' };
}
