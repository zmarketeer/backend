import { describe, expect, it } from 'vitest';
import { ProviderRegistryService } from '../src/modules/social/providers/provider-registry.service.js';
import { ProviderOrchestrator } from '../src/modules/social/providers/provider-orchestrator.service.js';
import { registerProvider } from '../src/modules/social/providers/capability-adapter.js';
import type { CapabilityProvider } from '../src/modules/social/capabilities.js';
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

  it('refuses a provider that declares the archive capability without a way to read a post', () => {
    // POST_CONTENT is the one optional method in the contract, because a provider that reads numbers may have no
    // route to the text. Declaring it without implementing it would let the archive job run and write nothing,
    // so the registry refuses the registration instead.
    expect(
      () => new ProviderRegistryService([testProvider({ capabilities: () => ['PROFILE', 'POST_CONTENT'] })]),
    ).toThrow(/declares POST_CONTENT but does not implement fetchPostContent/);
    // And a provider that does implement it registers, with the capability visible to the lookup.
    const withContent = new ProviderRegistryService([
      testProvider({
        capabilities: () => ['POST_CONTENT'],
        fetchPostContent: async (_handle: string, postUrl: string) =>
          providerOk({
            platform: 'TIKTOK',
            postUrl,
            postId: null,
            caption: 'hello',
            hashtags: ['#a'],
            mentions: [],
            links: [],
            media: [],
            publishedAt: null,
            fetchedAt: new Date(),
          }),
      }),
    ]);
    expect(withContent.providersFor('TIKTOK', 'POST_CONTENT')).toHaveLength(1);
    // A platform with nothing registered is unconfigured, not empty: the caller must be able to tell them apart.
    expect(withContent.providersFor('INSTAGRAM', 'POST_CONTENT')).toHaveLength(0);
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

/**
 * The chain rule (WORK.md items 13-17): how far down the chain the orchestrator goes, and what it keeps.
 */
describe('the orchestrator that walks the chain', () => {
  it('moves past a TRANSIENT refusal, serves from the next provider, and keeps the reason the first failed', async () => {
    let secondCalls = 0;
    const registry = new ProviderRegistryService([
      testProvider({ strategy: 'official_api', priority: 30, fetchProfile: async () => providerRefused('TRANSIENT', 'rate limited by the provider', 60) }),
      testProvider({
        strategy: 'scraper',
        priority: 10,
        fetchProfile: async (handle: string) => {
          secondCalls += 1;
          return providerOk({
            platform: 'TIKTOK',
            handle,
            displayName: 'Second',
            bio: null,
            avatarUrl: null,
            followers: 1,
            following: 0,
            posts: 0,
            verified: false,
            averageViews: null,
            fetchedAt: new Date(),
          });
        },
      }),
    ]);
    const outcome = await new ProviderOrchestrator(registry).profile('TIKTOK', 'someone');
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.servedBy).toBe('scraper');
    expect(secondCalls).toBe(1);
    // "The answer came from the second" is not the same fact as "the first was down", and only the second one
    // tells an operator to look at a key or a quota. So the failed attempt is kept, with its own words.
    expect(outcome.attempts).toEqual([
      { strategy: 'official_api', platform: 'TIKTOK', refusal: { type: 'TRANSIENT', reason: 'rate limited by the provider', retryAfterSeconds: 60 } },
    ]);
  });

  it('stops on GONE and never calls the provider after it', async () => {
    let secondCalls = 0;
    const registry = new ProviderRegistryService([
      testProvider({ strategy: 'official_api', priority: 30, fetchCoverageMetrics: async () => providerRefused('GONE', 'the post is 404') }),
      testProvider({
        strategy: 'scraper',
        priority: 10,
        fetchCoverageMetrics: async () => {
          secondCalls += 1;
          return providerRefused('TRANSIENT', 'should never be reached');
        },
      }),
    ]);
    const outcome = await new ProviderOrchestrator(registry).coverageMetrics('TIKTOK', 'someone', 'https://tiktok.com/p/1');
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.refusal.type).toBe('GONE');
    // The assertion that matters: the fallback was not merely unused, it was never invoked. A second provider
    // asked after GONE is the exact bug the rule exists to prevent.
    expect(secondCalls).toBe(0);
    expect(outcome.attempts).toHaveLength(1);
  });

  it('treats a provider that throws as one provider failing, not the platform going down', async () => {
    let secondCalls = 0;
    const registry = new ProviderRegistryService([
      testProvider({ strategy: 'official_api', priority: 30, fetchProfile: async () => { throw new Error('socket hang up'); } }),
      testProvider({
        strategy: 'scraper',
        priority: 10,
        fetchProfile: async (handle: string) => {
          secondCalls += 1;
          return providerOk({
            platform: 'TIKTOK',
            handle,
            displayName: null,
            bio: null,
            avatarUrl: null,
            followers: null,
            following: null,
            posts: null,
            verified: null,
            averageViews: null,
            fetchedAt: new Date(),
          });
        },
      }),
    ]);
    const outcome = await new ProviderOrchestrator(registry).profile('TIKTOK', 'someone');
    expect(secondCalls).toBe(1);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.attempts[0]!.refusal.reason).toBe('socket hang up');
  });

  it('answers UNSUPPORTED, not empty data, when no provider serves the platform', async () => {
    const outcome = await new ProviderOrchestrator(new ProviderRegistryService([])).profile('SNAPCHAT', 'someone');
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.refusal.type).toBe('UNSUPPORTED');
      // The sentence names the platform and the capability: "no route" is a different fact from "no numbers".
      expect(outcome.refusal.reason).toContain('SNAPCHAT');
      expect(outcome.refusal.reason).toContain('PROFILE');
    }
  });
});

/**
 * One registration, two ports (the reconciliation of #540's contract with the module's existing facts port).
 */
describe('the adapter between the provider contract and the facts collector', () => {
  it('serves PROFILE through both ports from one registration, and refuses the account-level questions it cannot answer', async () => {
    const provider = testProvider();
    const registered: unknown[] = [];
    const collector = { register: (entry: unknown) => registered.push(entry) };
    registerProvider(collector, provider);

    expect(registered).toHaveLength(1);
    const port = registered[0] as CapabilityProvider;

    // The same provider object, reachable through the collector's port...
    const viaFacts = (await port.fetchProfile('someone', 'TIKTOK')) as { handle: string; followers: number };
    expect(viaFacts.followers).toBe(10);
    // ...and through the chain the orchestrator walks.
    const viaChain = await new ProviderOrchestrator(new ProviderRegistryService([provider])).profile('TIKTOK', 'someone');
    expect(viaChain.ok).toBe(true);
    if (viaChain.ok) expect(viaChain.servedBy).toBe('scraper');

    // Only PROFILE is declared: a provider that answers per post cannot answer for an account, and saying so is
    // better than returning an empty list the collector would cache as "no posts".
    expect(port.capabilities()).toEqual(['PROFILE']);
    const posts = (await port.fetchPosts('someone', 'TIKTOK')) as { ok: boolean; detail: string; code: string };
    expect(posts.ok).toBe(false);
    expect(posts.code).toBe('UNSUPPORTED');
    expect(posts.detail).toContain('account-level');
  });

  it('turns a provider refusal into the collector\'s value, keeping the provider\'s own words', async () => {
    const provider = testProvider({ fetchProfile: async () => providerRefused('GONE', 'the account was deleted') });
    const registered: unknown[] = [];
    registerProvider({ register: (entry: unknown) => registered.push(entry) }, provider);
    const port = registered[0] as CapabilityProvider;
    const answer = (await port.fetchProfile('someone', 'TIKTOK')) as { ok: boolean; detail: string; code: string };
    expect(answer.ok).toBe(false);
    expect(answer.code).toBe('GONE');
    expect(answer.detail).toBe('the account was deleted');
  });
});
