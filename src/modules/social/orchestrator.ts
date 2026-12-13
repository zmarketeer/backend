import { Injectable } from '@nestjs/common';
import {
  type AdapterCapabilities,
  type PlatformAdapter,
  type PullFailure,
  type PullResult,
  type Refusal,
  type SocialPlatform,
  refusalOf,
} from './platform.js';
import { PlatformRegistry } from './registry.js';

/** What one provider said, kept so a screen or a log can show the whole chain, not just the last word. */
export type Attempt = {
  strategy: string;
  platform: SocialPlatform;
  refusal: Refusal;
  failure: PullFailure;
};

export type Orchestrated<T> =
  | { ok: true; value: T; servedBy: string; attempts: Attempt[] }
  | { ok: false; failure: PullFailure; attempts: Attempt[] };

type Capability = keyof Pick<AdapterCapabilities, 'accountMetrics' | 'postMetrics'>;

const CAPABILITY_LABEL: Record<Capability, string> = {
  accountMetrics: 'account metrics',
  postMetrics: 'post metrics',
};

/**
 * Walks a platform's providers in priority order and decides how far down the chain to go.
 *
 * The rule is the whole point of the three refusal kinds: a TRANSIENT or UNSUPPORTED answer from one
 * provider is a reason to ask the next, and a GONE answer is not - the thing being read does not exist,
 * and a second provider would spend quota to learn the same thing. Nothing here knows a platform, and
 * nothing here names a provider: it is given a chain and a call, and it reports which route served.
 */
@Injectable()
export class AdapterOrchestrator {
  constructor(private readonly registry: PlatformRegistry) {}

  async run<T>(input: {
    platform: SocialPlatform;
    capability: Capability;
    op: (adapter: PlatformAdapter) => Promise<PullResult<T>>;
  }): Promise<Orchestrated<T>> {
    const attempts: Attempt[] = [];
    const fail = (failure: PullFailure): Orchestrated<T> => ({ ok: false, failure, attempts });

    if (!this.registry.has(input.platform)) {
      return fail({
        ok: false,
        code: 'UNSUPPORTED',
        detail: `No social adapter is registered for platform ${input.platform}`,
        retryable: false,
      });
    }

    const capable = this.registry.providers(input.platform).filter((adapter) => adapter.capabilities[input.capability]);
    if (!capable.length) {
      return fail({
        ok: false,
        code: 'UNSUPPORTED',
        detail: `${input.platform} does not publish ${CAPABILITY_LABEL[input.capability]} this product can read`,
        retryable: false,
      });
    }

    // An unconfigured provider cannot be asked, and that is not the platform being unavailable: it is
    // this deployment missing a key. The refusal is named for what it is so the card can say so.
    const usable = capable.filter((adapter) => adapter.isConfigured());
    if (!usable.length) {
      return fail({
        ok: false,
        code: 'NOT_CONFIGURED',
        detail: `${input.platform} is not configured on this deployment`,
        retryable: false,
      });
    }

    let last: PullFailure | null = null;
    for (const adapter of usable) {
      let result: PullResult<T>;
      try {
        result = await input.op(adapter);
      } catch (error) {
        // An adapter that throws is one provider's failure, not the chain's: it is recorded as the
        // transient thing it is and the next provider gets its turn.
        result = {
          ok: false,
          code: 'PLATFORM_ERROR',
          detail: error instanceof Error ? error.message : String(error),
          retryable: true,
        };
      }
      if (result.ok) return { ok: true, value: result, servedBy: adapter.strategy, attempts };
      const refusal = refusalOf(result);
      attempts.push({ strategy: adapter.strategy, platform: adapter.platform, refusal, failure: result });
      last = result;
      if (refusal === 'GONE') return fail(result);
    }
    return fail(last as PullFailure);
  }
}
