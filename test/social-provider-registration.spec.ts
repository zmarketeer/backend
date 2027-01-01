import { describe, expect, it } from 'vitest';
import { ProviderRegistryService } from '../src/modules/social/providers/provider-registry.service.js';
import {
  RapidApiSocialProvider,
  scraperKeysPresent,
} from '../src/modules/social/providers/rapidapi-social.provider.js';
import { createRealSocialProviders } from '../src/modules/social/providers/providers.js';

/**
 * The scraper is registered when a key exists, and says exactly what it cannot do when one does not.
 *
 * The failure this guards is a provider that looks configured: a registry holding the scraper, a console drawing
 * a worker as ready, and every read refusing because nobody wrote the payload mapping. So the tests below pin
 * both halves - that the registration follows the credential, and that the refusals name which state this is
 * rather than saying something generic.
 */
describe('the scraper provider and its credential', () => {
  it('reads a credential as present only when it has a value', () => {
    expect(scraperKeysPresent({})).toBe(false);
    expect(scraperKeysPresent({ SOCIAL_SCRAPER_KEYS: '' })).toBe(false);
    expect(scraperKeysPresent({ SOCIAL_SCRAPER_KEYS: '   ' })).toBe(false);
    expect(scraperKeysPresent({ SOCIAL_SCRAPER_KEYS: 'key-1' })).toBe(true);
  });

  it('registers nothing without a key, so the registry is empty rather than broken', () => {
    expect(createRealSocialProviders({})).toEqual([]);
    const registry = new ProviderRegistryService(createRealSocialProviders({}));
    expect(registry.platforms()).toEqual([]);
    expect(registry.providersFor('instagram', 'PROFILE')).toEqual([]);
  });

  it('registers the scraper the moment a key appears, under the scraper strategy', () => {
    const providers = createRealSocialProviders({ SOCIAL_SCRAPER_KEYS: 'key-1' });
    expect(providers).toHaveLength(1);
    expect(providers[0]).toBeInstanceOf(RapidApiSocialProvider);
    const registry = new ProviderRegistryService(providers);
    expect(registry.platforms()).toEqual(['instagram']);
    expect(registry.providersFor('instagram', 'PROFILE')).toHaveLength(1);
    expect(registry.providersFor('instagram', 'ENGAGEMENT')).toHaveLength(1);
    // The provenance a caller reads back says a scraper answered, never a mock and never an official API.
    expect(registry.all('instagram')[0]!.strategy).toBe('scraper');
  });

  it('declares no POST_CONTENT, so the archive capability reads as having no route rather than as waiting', () => {
    const registry = new ProviderRegistryService(createRealSocialProviders({ SOCIAL_SCRAPER_KEYS: 'key-1' }));
    expect(registry.providersFor('instagram', 'POST_CONTENT')).toEqual([]);
  });

  it('refuses a profile read with the reason it cannot answer: no response was ever captured', async () => {
    const answer = await new RapidApiSocialProvider().fetchProfile('someone');
    expect(answer.ok).toBe(false);
    if (answer.ok) throw new Error('unreachable');
    expect(answer.refusal.type).toBe('UNSUPPORTED');
    expect(answer.refusal.reason).toContain('no response from this host has ever been captured');
  });

  it('refuses per-post metrics with the mismatch named: a post list is not a post by URL', async () => {
    const answer = await new RapidApiSocialProvider().fetchCoverageMetrics('someone', 'https://instagram.com/p/x');
    expect(answer.ok).toBe(false);
    if (answer.ok) throw new Error('unreachable');
    expect(answer.refusal.type).toBe('UNSUPPORTED');
    expect(answer.refusal.reason).toContain("an account's post list");
  });
});
