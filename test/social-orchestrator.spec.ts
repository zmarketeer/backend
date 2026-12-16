import { describe, expect, it } from 'vitest';
import { AccountCollectorService } from '../src/modules/social/account-collector.service.js';
import type { SocialSpendService } from '../src/modules/social/spend.service.js';
import { PostCollectorService } from '../src/modules/social/post-collector.service.js';
import { AdapterOrchestrator } from '../src/modules/social/orchestrator.js';
import {
  type AccountGrant,
  type AccountReading,
  type AdapterCapabilities,
  type PlatformAdapter,
  type PostReading,
  type PostRef,
  type PullFailure,
  type PullResult,
  type SocialPlatform,
  refusalOf,
} from '../src/modules/social/platform.js';
import { PlatformRegistry } from '../src/modules/social/registry.js';

/**
 * The chain, tested against stub providers only.
 *
 * Nothing here is a real platform or a real key: what is under test is the rule that decides how far
 * down a platform's providers to go. A provider that is out of quota hands over; a provider that does
 * not serve the capability hands over; a provider that says the thing is gone stops the chain, because
 * asking a second provider about a deleted post spends quota to learn the same thing.
 */

const grant = (platform: SocialPlatform): AccountGrant => ({
  platform,
  externalAccountId: `${platform}-1`,
  handle: 'creator',
  accessToken: 'token',
  refreshToken: null,
  expiresAt: null,
  scopes: [],
});

const READING: AccountReading = { followers: 100, avatarUrl: null, avgViews: 10, avgLikes: 1, avgComments: 0 };

class Provider implements PlatformAdapter {
  calls: string[] = [];
  postCalls = 0;

  constructor(
    readonly platform: SocialPlatform,
    readonly strategy: string,
    readonly priority: number,
    private readonly outcome: PullResult<{ reading: AccountReading }> = { ok: true, reading: READING },
    capabilities: Partial<AdapterCapabilities> = {},
    private readonly configured = true,
  ) {
    this.capabilities = { accountMetrics: true, postMetrics: true, postMetricFields: ['views'], oauth: false, ...capabilities };
  }

  readonly capabilities: AdapterCapabilities;

  isConfigured() {
    return this.configured;
  }
  authorizeUrl() {
    return '';
  }
  async exchangeCode(): Promise<PullResult<{ grant: AccountGrant }>> {
    return { ok: false, code: 'UNSUPPORTED', detail: 'not used', retryable: false };
  }
  async refresh(g: AccountGrant): Promise<PullResult<{ grant: AccountGrant }>> {
    return { ok: true, grant: g };
  }
  async fetchAccountMetrics(): Promise<PullResult<{ reading: AccountReading }>> {
    this.calls.push('account');
    return this.outcome;
  }
  async fetchPostMetrics(): Promise<PullResult<{ reading: PostReading }>> {
    this.postCalls += 1;
    return { ok: false, code: 'POST_NOT_FOUND', detail: 'gone', retryable: false };
  }
  parsePostUrl(url: string): PostRef | null {
    const prefix = `https://example.test/${this.platform}/`;
    return url.startsWith(prefix) ? { externalId: url.slice(prefix.length) } : null;
  }
}

const registryOf = (...adapters: PlatformAdapter[]) => new PlatformRegistry(adapters);
const orchestratorOf = (registry: PlatformRegistry) => new AdapterOrchestrator(registry);

const failure = (code: PullFailure['code'], retryable = true): PullResult<{ reading: AccountReading }> => ({
  ok: false,
  code,
  detail: `stub said ${code}`,
  retryable,
});

describe('the three refusal kinds', () => {
  it('maps every typed failure to one of them, and never leaves a code unclassified', () => {
    const codes: PullFailure['code'][] = ['NOT_CONFIGURED', 'NOT_AUTHORIZED', 'TOKEN_EXPIRED', 'POST_NOT_FOUND', 'UNSUPPORTED', 'RATE_LIMITED', 'PLATFORM_ERROR'];
    const mapped = Object.fromEntries(codes.map((code) => [code, refusalOf({ ok: false, code, detail: '', retryable: true })]));
    expect(mapped).toEqual({
      NOT_CONFIGURED: 'UNSUPPORTED',
      NOT_AUTHORIZED: 'GONE',
      TOKEN_EXPIRED: 'TRANSIENT',
      POST_NOT_FOUND: 'GONE',
      UNSUPPORTED: 'UNSUPPORTED',
      RATE_LIMITED: 'TRANSIENT',
      PLATFORM_ERROR: 'TRANSIENT',
    });
  });
});

describe('walking a platform chain', () => {
  it('falls through a provider that is out of quota and reports which route served', async () => {
    const first = new Provider('YOUTUBE', 'official', 100, failure('RATE_LIMITED'));
    const second = new Provider('YOUTUBE', 'scraper', 50);
    const accounts = new AccountCollectorService(orchestratorOf(registryOf(first, second)), registryOf(first, second));

    const result = await accounts.collect(grant('YOUTUBE'));
    expect(result).toMatchObject({ ok: true, reading: { followers: 100 } });
    expect(first.calls).toEqual(['account']);
    expect(second.calls).toEqual(['account']);
  });

  it('falls through a provider that does not serve the capability', async () => {
    const first = new Provider('YOUTUBE', 'official', 100, failure('UNSUPPORTED', false));
    const second = new Provider('YOUTUBE', 'scraper', 50);
    const registry = registryOf(first, second);
    const outcome = await orchestratorOf(registry).run<{ reading: AccountReading }>({
      platform: 'YOUTUBE',
      capability: 'accountMetrics',
      op: (adapter) => adapter.fetchAccountMetrics(grant('YOUTUBE')),
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.ok && outcome.servedBy).toBe('scraper');
  });

  it('stops dead when the thing being read is gone, without asking the next provider', async () => {
    const first = new Provider('YOUTUBE', 'official', 100, failure('POST_NOT_FOUND', false));
    const second = new Provider('YOUTUBE', 'scraper', 50);
    const registry = registryOf(first, second);
    const outcome = await orchestratorOf(registry).run<{ reading: AccountReading }>({
      platform: 'YOUTUBE',
      capability: 'accountMetrics',
      op: (adapter) => adapter.fetchAccountMetrics(grant('YOUTUBE')),
    });
    expect(outcome.ok).toBe(false);
    expect(!outcome.ok && outcome.failure.code).toBe('POST_NOT_FOUND');
    expect(first.calls).toEqual(['account']);
    expect(second.calls).toEqual([]);
  });

  it('asks the higher priority provider first, whatever order they were registered in', async () => {
    const low = new Provider('YOUTUBE', 'scraper', 10);
    const high = new Provider('YOUTUBE', 'official', 100);
    const registry = registryOf(low, high);
    expect(registry.providers('YOUTUBE').map((adapter) => adapter.strategy)).toEqual(['official', 'scraper']);

    const outcome = await orchestratorOf(registry).run<{ reading: AccountReading }>({
      platform: 'YOUTUBE',
      capability: 'accountMetrics',
      op: (adapter) => adapter.fetchAccountMetrics(grant('YOUTUBE')),
    });
    expect(outcome.ok && outcome.servedBy).toBe('official');
    expect(high.calls).toEqual(['account']);
    expect(low.calls).toEqual([]);
  });

  it('reports the last refusal with the chain it walked when every provider fails', async () => {
    const first = new Provider('YOUTUBE', 'official', 100, failure('RATE_LIMITED'));
    const second = new Provider('YOUTUBE', 'scraper', 50, failure('TOKEN_EXPIRED'));
    const registry = registryOf(first, second);
    const outcome = await orchestratorOf(registry).run<{ reading: AccountReading }>({
      platform: 'YOUTUBE',
      capability: 'accountMetrics',
      op: (adapter) => adapter.fetchAccountMetrics(grant('YOUTUBE')),
    });
    expect(outcome.ok).toBe(false);
    expect(!outcome.ok && outcome.failure.code).toBe('TOKEN_EXPIRED');
    expect(!outcome.ok && outcome.attempts.map((a) => [a.strategy, a.refusal])).toEqual([
      ['official', 'TRANSIENT'],
      ['scraper', 'TRANSIENT'],
    ]);
  });

  it('keeps an unconfigured provider out of the chain and says so when it is the only one', async () => {
    const only = new Provider('YOUTUBE', 'official', 100, { ok: true, reading: READING }, {}, false);
    const registry = registryOf(only);
    const outcome = await orchestratorOf(registry).run<{ reading: AccountReading }>({
      platform: 'YOUTUBE',
      capability: 'accountMetrics',
      op: (adapter) => adapter.fetchAccountMetrics(grant('YOUTUBE')),
    });
    expect(outcome.ok).toBe(false);
    expect(!outcome.ok && outcome.failure.code).toBe('NOT_CONFIGURED');
    expect(only.calls).toEqual([]);
  });

  it('refuses two providers for one platform under the same strategy name', () => {
    expect(() => registryOf(new Provider('X', 'scraper', 10), new Provider('X', 'scraper', 20))).toThrow(/same platform and strategy/);
  });
});

describe('the open door', () => {
  /**
   * The extensibility claim in one case: a provider that exists only in this file is served by both
   * collectors the moment it is registered, and the collectors were not touched to make it work. If the
   * registration is removed, `has` is false and this case fails - which is the point of asserting it.
   */
  it('serves a provider that exists only in this test, with no other file changed', async () => {
    class ThrowawayProvider extends Provider {}
    const before = registryOf();
    expect(before.has('TIKTOK')).toBe(false);

    const throwaway = new ThrowawayProvider('TIKTOK', 'throwaway-scraper', 1);
    const registry = registryOf(throwaway);
    expect(registry.has('TIKTOK')).toBe(true);

    const accounts = new AccountCollectorService(orchestratorOf(registry), registry);
    const posts = new PostCollectorService(orchestratorOf(registry), registry, null as unknown as SocialSpendService);

    const account = await accounts.collect(grant('TIKTOK'));
    expect(account).toMatchObject({ platform: 'TIKTOK', ok: true, reading: { followers: 100 } });
    expect(posts.fieldsFor('https://example.test/TIKTOK/video-1')).toEqual(['views']);
  });
});
