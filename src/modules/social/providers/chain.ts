import type { Capability, Platform } from '../capabilities.js';
import { endsChain, type ProviderRefusal, type ProviderResult, type SocialProvider } from './contract.js';

/** What one provider said, kept so a screen or a log can show the whole chain rather than the last word. */
export type ChainAttempt = {
  strategy: string;
  platform: Platform;
  refusal: ProviderRefusal;
};

export type ChainOutcome<T> =
  | { ok: true; value: T; servedBy: string; attempts: ChainAttempt[] }
  | { ok: false; refusal: ProviderRefusal; attempts: ChainAttempt[] };

/**
 * Walks a platform's providers in priority order and decides how far down the chain to go (WORK.md items 13-16).
 *
 * The rule is the whole reason the refusals are three kinds rather than an exception: TRANSIENT and UNSUPPORTED
 * are reasons to ask the next provider, and GONE is not - the thing being read does not exist, and a second
 * provider would spend a call to learn the same thing. Nothing here names a platform or a provider: it is given a
 * chain and a call, and it reports which route served.
 *
 * Two things it does deliberately:
 * - **A provider that throws is one provider's failure, not the chain's.** It is recorded as TRANSIENT with the
 *   provider's own words and the next one gets its turn, because an adapter with a bug must not take a platform
 *   offline while a second route exists.
 * - **Every attempt is kept, including the ones that were skipped over.** "The answer came from the second
 *   provider" and "the first was down" are two different facts, and only the second one tells an operator to look
 *   at a key or a quota.
 */
export async function walkChain<T>(input: {
  providers: SocialProvider[];
  capability: Capability;
  platform: Platform;
  call: (provider: SocialProvider) => Promise<ProviderResult<T>>;
}): Promise<ChainOutcome<T>> {
  const attempts: ChainAttempt[] = [];
  if (!input.providers.length) {
    return {
      ok: false,
      attempts,
      refusal: {
        type: 'UNSUPPORTED',
        reason: `No provider serves ${input.capability} for ${input.platform} in this deployment`,
      },
    };
  }

  for (const provider of input.providers) {
    let result: ProviderResult<T>;
    try {
      result = await input.call(provider);
    } catch (error) {
      result = {
        ok: false,
        refusal: { type: 'TRANSIENT', reason: error instanceof Error ? error.message : String(error) },
      };
    }
    if (result.ok) return { ok: true, value: result.value, servedBy: provider.strategy, attempts };
    attempts.push({ strategy: provider.strategy, platform: provider.platform, refusal: result.refusal });
    // GONE ends the chain here: nothing below this line runs, which is the rule the tests pin by counting calls.
    if (endsChain(result.refusal)) return { ok: false, refusal: result.refusal, attempts };
  }

  const last = attempts[attempts.length - 1]!;
  return { ok: false, refusal: last.refusal, attempts };
}
