import { afterEach, describe, expect, it } from 'vitest';
import { walkChain } from '../src/modules/social/providers/chain.js';
import { ProviderRegistryService } from '../src/modules/social/providers/provider-registry.service.js';
import { MockSocialProvider, REAL_STRATEGIES, mocksEnabled, MOCK_SWITCH } from '../src/modules/social/providers/mock-provider.js';
import { createSocialProviders } from '../src/modules/social/providers/providers.js';
import { ProviderOrchestrator } from '../src/modules/social/providers/provider-orchestrator.service.js';
import type { NormalizedProfile } from '../src/modules/social/providers/contract.js';

/**
 * WORK.md items 38 and 39: the fakes, and the fence that stops them passing as real.
 *
 * The failure these exist to prevent is not a crash: it is a green test that proves nothing, and a number that
 * moved because a job moved it. So every case here is about what a fake may *claim*, not about what it returns.
 */
const profile = (platform: string): NormalizedProfile => ({
  platform,
  handle: 'mock-handle',
  displayName: 'Mock',
  bio: null,
  avatarUrl: null,
  followers: 1000,
  following: 100,
  posts: 10,
  verified: false,
  averageViews: 250,
  fetchedAt: new Date('2026-12-22T09:00:00Z'),
});

const original = { ...process.env };
afterEach(() => {
  process.env = { ...original };
});

describe('the mock switch', () => {
  it('is off unless it is asked for, and never on in production', () => {
    expect(mocksEnabled({} as NodeJS.ProcessEnv)).toBe(false);
    expect(mocksEnabled({ [MOCK_SWITCH]: 'true' } as NodeJS.ProcessEnv)).toBe(true);
    // The switch is not an argument for a deployment: an invented follower count must not reach a brand.
    expect(mocksEnabled({ [MOCK_SWITCH]: 'true', NODE_ENV: 'production' } as NodeJS.ProcessEnv)).toBe(false);
    expect(createSocialProviders({ NODE_ENV: 'production', [MOCK_SWITCH]: 'true' } as NodeJS.ProcessEnv)).toEqual([]);
    expect(createSocialProviders({} as NodeJS.ProcessEnv)).toEqual([]);
  });

  it('registers one fake per platform when it is on, and the registry refuses them otherwise', () => {
    // The switch is read from the process, not from an argument a caller can pass: that is the point of it.
    process.env[MOCK_SWITCH] = 'true';
    delete process.env.NODE_ENV;
    const providers = createSocialProviders({ [MOCK_SWITCH]: 'true' } as NodeJS.ProcessEnv);
    expect(providers.length).toBeGreaterThan(0);
    expect(new ProviderRegistryService(providers).providersFor('INSTAGRAM', 'PROFILE').length).toBe(1);

    // A mock registered in a process that did not ask for one is refused at construction, not discovered later.
    delete process.env[MOCK_SWITCH];
    expect(() => new ProviderRegistryService([new MockSocialProvider('INSTAGRAM', { profile: profile('INSTAGRAM') })])).toThrow(
      new RegExp(MOCK_SWITCH),
    );
    // And in production the switch is not an argument for it.
    process.env[MOCK_SWITCH] = 'true';
    process.env.NODE_ENV = 'production';
    expect(() => new ProviderRegistryService([new MockSocialProvider('INSTAGRAM', { profile: profile('INSTAGRAM') })])).toThrow(
      /production/,
    );
  });

  it('cannot pass a test that claims a real provider answered', async () => {
    process.env[MOCK_SWITCH] = 'true';
    const mock = new MockSocialProvider('INSTAGRAM', { profile: profile('INSTAGRAM') });
    const outcome = await walkChain<NormalizedProfile>({
      platform: 'INSTAGRAM',
      capability: 'PROFILE',
      providers: [mock],
      call: (provider) => provider.fetchProfile('mock-handle'),
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // The fence: the provenance names the fake, and it is not one of the strategies that mean a platform answered.
    expect(outcome.servedBy).toBe('mock');
    expect(REAL_STRATEGIES as readonly string[]).not.toContain(outcome.servedBy);
    // And the chain records the fake as the fake in every attempt it keeps.
    expect(outcome.attempts.every((attempt) => attempt.strategy !== 'scraper')).toBe(true);
  });

  it('answers only the capabilities it was configured with', async () => {
    process.env[MOCK_SWITCH] = 'true';
    const registry = new ProviderRegistryService([new MockSocialProvider('INSTAGRAM', { profile: profile('INSTAGRAM') })]);
    const orchestrator = new ProviderOrchestrator(registry);
    const read = await orchestrator.profile('INSTAGRAM', 'mock-handle');
    expect(read.ok).toBe(true);
    // No coverage metrics and no post content were configured, so neither can be answered - and the archive's own
    // read must come back unconfigured rather than inventing a post.
    const metrics = await orchestrator.coverageMetrics('INSTAGRAM', 'mock-handle', 'https://mock.invalid/post');
    expect(metrics.ok).toBe(false);
    const content = await orchestrator.postContent('INSTAGRAM', 'mock-handle', 'https://mock.invalid/post');
    expect(content.ok).toBe(false);
    if (!content.ok) expect(content.refusal.type).toBe('UNSUPPORTED');
  });
});
