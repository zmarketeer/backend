import { describe, expect, it } from 'vitest';
import { AdapterOrchestrator } from '../src/modules/social/orchestrator.js';
import {
  type AccountGrant,
  type AccountReading,
  type AdapterCapabilities,
  type PlatformAdapter,
  type PostReading,
  type PostRef,
  type PullResult,
  type SocialPlatform,
} from '../src/modules/social/platform.js';
import { PlatformRegistry } from '../src/modules/social/registry.js';
import { createAdapters } from '../src/modules/social/social.module.js';

/**
 * The door a new platform walks through (WORK.md item 7), and the wall around the platform next to it.
 *
 * Two things the collector has to keep as platforms are added:
 *
 * 1. A platform that is registered is served, and a platform that is not is refused by name. Both halves
 *    are asserted in the same case, because either one alone proves nothing: a test that only shows the
 *    new platform working would pass just as well if the registry had a hardcoded list, and a test that
 *    only shows the refusal would pass if nothing could ever be registered.
 * 2. One platform's failure is that platform's failure. A provider that throws must not take the read of
 *    another platform with it, which is the whole reason the chain records attempts instead of rethrowing.
 *
 * Nothing here is a real platform or a real key. The platform under test is `SNAPCHAT`, which this build
 * does not carry: if a later change does carry it, the first case fails loudly rather than quietly testing
 * nothing, and the platform is swapped for one that is still absent.
 */

const NOT_CARRIED: SocialPlatform = 'SNAPCHAT';

const READING: AccountReading = { followers: 100, avatarUrl: null, avgViews: 10, avgLikes: 1, avgComments: 0 };

const grant = (platform: SocialPlatform): AccountGrant => ({
  platform,
  externalAccountId: `${platform}-1`,
  handle: 'creator',
  accessToken: 'token',
  refreshToken: null,
  expiresAt: null,
  scopes: [],
});

/** The smallest adapter that satisfies the port: what is under test is wiring, not a platform. */
class StubAdapter implements PlatformAdapter {
  calls = 0;

  readonly capabilities: AdapterCapabilities = {
    accountMetrics: true,
    postMetrics: true,
    postMetricFields: ['views'],
    oauth: false,
  };

  constructor(
    readonly platform: SocialPlatform,
    readonly strategy: string,
    readonly priority: number,
    private readonly answer: () => Promise<PullResult<{ reading: AccountReading }>> = async () => ({ ok: true, reading: READING }),
  ) {}

  isConfigured() {
    return true;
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
    this.calls += 1;
    return this.answer();
  }
  async fetchPostMetrics(): Promise<PullResult<{ reading: PostReading }>> {
    return { ok: false, code: 'UNSUPPORTED', detail: 'not used', retryable: false };
  }
  parsePostUrl(): PostRef | null {
    return null;
  }
}

const read = (orchestrator: AdapterOrchestrator, platform: SocialPlatform) =>
  orchestrator.run<{ reading: AccountReading }>({
    platform,
    capability: 'accountMetrics',
    op: (adapter) => adapter.fetchAccountMetrics(grant(platform)),
  });

describe('a platform this build does not carry', () => {
  it('is refused by name, and served the moment it is registered - with no other file changed', async () => {
    const builtIn = createAdapters();

    // The list this build ships. Asserted, so the case below cannot pass on a platform that is already
    // carried, and so a change to the list is visible here rather than only in a production refusal.
    expect(builtIn.map((adapter) => adapter.platform)).toContain('YOUTUBE');
    expect(builtIn.map((adapter) => adapter.platform)).not.toContain(NOT_CARRIED);

    // Half one: nothing registered, and the refusal names the platform rather than reading nothing.
    const closed = await read(new AdapterOrchestrator(new PlatformRegistry(builtIn)), NOT_CARRIED);
    expect(closed.ok).toBe(false);
    expect(!closed.ok && closed.failure.code).toBe('UNSUPPORTED');
    expect(!closed.ok && closed.failure.detail).toContain(`No social adapter is registered for platform ${NOT_CARRIED}`);

    // Half two: one stub added in this test, and the same call is served - the registry, the orchestrator
    // and the collectors are untouched.
    const added = new StubAdapter(NOT_CARRIED, 'stub', 10);
    const opened = await read(new AdapterOrchestrator(new PlatformRegistry([...builtIn, added])), NOT_CARRIED);
    expect(opened.ok).toBe(true);
    expect(opened.ok && opened.servedBy).toBe('stub');
    expect(added.calls).toBe(1);
  });
});

describe('one platform failing', () => {
  it('does not stop the platform beside it', async () => {
    const broken = new StubAdapter('YOUTUBE', 'official', 100, async () => {
      throw new Error('the provider died mid-call');
    });
    const working = new StubAdapter(NOT_CARRIED, 'stub', 100);
    const orchestrator = new AdapterOrchestrator(new PlatformRegistry([broken, working]));

    // The throwing platform is reported as a transient platform error, not thrown out of the orchestrator.
    const failed = await read(orchestrator, 'YOUTUBE');
    expect(failed.ok).toBe(false);
    expect(!failed.ok && failed.failure.code).toBe('PLATFORM_ERROR');

    // And the read of the other platform is unaffected: same orchestrator, same registry, one call later.
    const fine = await read(orchestrator, NOT_CARRIED);
    expect(fine.ok).toBe(true);
    expect(fine.ok && fine.value.reading).toEqual(READING);
    expect(working.calls).toBe(1);
  });

  it('does not stop the next provider of the same platform', async () => {
    // The same rule one level down: a provider that throws is one route's failure, and the chain goes on.
    const broken = new StubAdapter('YOUTUBE', 'official', 100, async () => {
      throw new Error('the provider died mid-call');
    });
    const fallback = new StubAdapter('YOUTUBE', 'scraper', 50);
    const outcome = await read(new AdapterOrchestrator(new PlatformRegistry([broken, fallback])), 'YOUTUBE');

    expect(outcome.ok).toBe(true);
    expect(outcome.ok && outcome.servedBy).toBe('scraper');
    expect(outcome.ok && outcome.attempts.map((attempt) => attempt.strategy)).toEqual(['official']);
    expect(outcome.ok && outcome.attempts[0].refusal).toBe('TRANSIENT');
  });
});
