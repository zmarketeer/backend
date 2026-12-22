import { describe, expect, it } from 'vitest';
import { ProviderRegistryService } from '../src/modules/social/providers/provider-registry.service.js';
import {
  endsChain,
  providerOk,
  providerRefused,
  type SocialProvider,
} from '../src/modules/social/providers/contract.js';

/**
 * The provider contract and the registry that resolves it (WORK.md section 6, items 1-7).
 *
 * The point of these tests is the door, not the implementations: a platform is added by registering a provider
 * and touching nothing else, and a provider that cannot answer is not asked. Everything here uses a provider
 * that exists only in this file, which is the same thing a real provider does on the day it lands.
 */

/** A provider that exists only in this test, standing in for the one that will be written next. */
function testProvider(overrides: Partial<SocialProvider> = {}): SocialProvider {
  return {
    platform: 'TIKTOK',
    strategy: 'scraper',
    priority: 10,
    capabilities: () => ['PROFILE', 'ENGAGEMENT'],
    fetchProfile: async (handle: string) =>
      providerOk({
        platform: 'TIKTOK',
        handle,
        displayName: 'Test',
        bio: null,
        avatarUrl: null,
        followers: 10,
        following: 1,
        posts: 2,
        verified: false,
        averageViews: null,
        fetchedAt: new Date(),
      }),
    fetchCoverageMetrics: async (_handle: string, postUrl: string) =>
      providerOk({
        platform: 'TIKTOK',
        postUrl,
        views: 1,
        likes: 2,
        comments: 3,
        shares: 4,
        saves: 5,
        fetchedAt: new Date(),
      }),
    ...overrides,
  };
}

describe('the provider contract', () => {
  it('lets a provider added in a test be found by the lookup the orchestrator reads, with no other file changed', () => {
    // This is the open-door test (item 7): the provider below is not registered in any module, and the registry
    // still resolves it. If the registration is what makes a provider reachable, removing it must make the
    // registry miss it - which the mutation in the commit message proves.
    const registry = new ProviderRegistryService([testProvider()]);
    const found = registry.providersFor('TIKTOK', 'PROFILE');
    expect(found.map((provider) => provider.strategy)).toEqual(['scraper']);
    // And a platform nobody registered is not served at all, rather than silently served by the same provider.
    expect(registry.providersFor('SNAPCHAT', 'PROFILE')).toEqual([]);
  });

  it('orders the chain by priority, and never asks a provider for a capability it does not carry', () => {
    const registry = new ProviderRegistryService([
      testProvider({ strategy: 'official_api', priority: 30 }),
      testProvider({ strategy: 'scraper', priority: 10 }),
      testProvider({ strategy: 'manual', priority: 20, capabilities: () => ['PROFILE'] }),
    ]);
    expect(registry.providersFor('TIKTOK', 'PROFILE').map((p) => p.strategy)).toEqual([
      'official_api',
      'manual',
      'scraper',
    ]);
    // Only two of the three carry engagement, so the manual one is not asked and does not spend a call.
    expect(registry.providersFor('TIKTOK', 'ENGAGEMENT').map((p) => p.strategy)).toEqual([
      'official_api',
      'scraper',
    ]);
  });

  it('refuses to start with two providers claiming the same platform, strategy and priority', () => {
    expect(() => new ProviderRegistryService([testProvider(), testProvider()])).toThrow(/same platform, strategy and priority/);
  });
});

describe('the three refusal types', () => {
  it('ends the chain only on GONE, because nothing another provider asks can change a deletion', () => {
    const gone = providerRefused<never>('GONE', 'the post is 404');
    const transient = providerRefused<never>('TRANSIENT', 'rate limited', 60);
    const unsupported = providerRefused<never>('UNSUPPORTED', 'no engagement endpoint');
    expect(gone.ok || transient.ok || unsupported.ok).toBe(false);
    if (gone.ok || transient.ok || unsupported.ok) return;
    expect(endsChain(gone.refusal)).toBe(true);
    expect(endsChain(transient.refusal)).toBe(false);
    expect(endsChain(unsupported.refusal)).toBe(false);
  });

  it('carries the retry hint a transient refusal may have, without promising one', () => {
    const refused = providerRefused<never>('TRANSIENT', 'rate limited', 60);
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.refusal.retryAfterSeconds).toBe(60);
      expect(refused.refusal.reason).toBe('rate limited');
    }
  });
});
