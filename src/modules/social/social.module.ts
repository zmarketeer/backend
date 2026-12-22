import { Module } from '@nestjs/common';
import { AccountCollectorService } from './account-collector.service.js';
import { ScrapingKeyPool } from './key-pool.js';
import { LegacyScrapingAccountsMigration } from './legacy-accounts.migration.js';
import { AdapterOrchestrator } from './orchestrator.js';
import { ScraperClient } from './scraper.client.js';
import { InstagramAdapter } from './adapters/instagram.adapter.js';
import { YouTubeAdapter } from './adapters/youtube.adapter.js';
import type { PlatformAdapter } from './platform.js';
import { PostCollectorService } from './post-collector.service.js';
import { PlatformRegistry, SOCIAL_ADAPTERS } from './registry.js';
import { ProviderOrchestrator } from './providers/provider-orchestrator.service.js';
import { ProviderRegistryService, SOCIAL_PROVIDERS } from './providers/provider-registry.service.js';
import { createSocialProviders } from './providers/providers.js';
import { SocialSpendService } from './spend.service.js';
import { ScrapingPoolsService } from './scraping-pools.service.js';
import { ScrapingPoolNotifier } from './scraping-pool-notifier.js';
import { ScrapingPoolStatisticsService } from './scraping-pool-statistics.service.js';
import { SocialSweepService } from './sweep.service.js';
import { SocialFactsService } from './social-facts.service.js';
import { CapabilityCollector } from './capability-collector.js';
import { RapidApiProvider } from './adapters/rapidapi.provider.js';
import type { CapabilityProvider } from './capabilities.js';

/**
 * Wiring for the social collectors.
 *
 * The adapter list is the one line a new platform touches. Everything else in this module depends on
 * the port, so adding Instagram later is one adapter file and one entry here, with no change to either
 * collector, no change to a controller, and no change to a screen that reads a capability.
 */
/**
 * Every adapter this build carries, in one list.
 *
 * The Nest module and the worker both build their adapters here, because the worker has no container
 * to inject into. One list means the two cannot disagree about which platforms exist, and adding a
 * platform is still one adapter file plus one line here.
 */
export function createAdapters(scraper?: ScraperClient): PlatformAdapter[] {
  // The Instagram adapter is handed the client rather than reading a token of its own: the pool is the
  // one place a provider key lives, and the ceilings on it only apply if every caller goes through it.
  return [new YouTubeAdapter(), new InstagramAdapter(scraper)];
}

@Module({
  providers: [
    YouTubeAdapter,
    InstagramAdapter,
    { provide: SOCIAL_ADAPTERS, useFactory: (scraper: ScraperClient) => createAdapters(scraper), inject: [ScraperClient] },
    // The provider contract's list (WORK.md items 1-7, 38). Empty in a normal deployment: the first real provider is
    // the RapidAPI one (#360), and it waits on an account and a key. An empty list is the honest state - no collector
    // that reads this registry will believe a platform is served when nothing serves it. With SCRAPER_USE_MOCKS the
    // fakes are registered instead, each one a `mock` strategy so nothing can report it as a real route.
    { provide: SOCIAL_PROVIDERS, useFactory: () => createSocialProviders() },
    ProviderRegistryService,
    // The orchestrator the worker used to build by hand (WORK.md item 25 needs it from the API too). One
    // instance, one registry: a provider registered once serves the influencer reads and the brand reads.
    ProviderOrchestrator,
    PlatformRegistry,
    AdapterOrchestrator,
    ScrapingKeyPool,
    ScrapingPoolsService,
    ScrapingPoolNotifier,
    ScrapingPoolStatisticsService,
    LegacyScrapingAccountsMigration,
    ScraperClient,
    AccountCollectorService,
    PostCollectorService,
    SocialSpendService,
    SocialSweepService,
    // The capability path: facts first, the pool behind one provider, and a collector that asks for a
    // capability rather than a provider. A second provider is one entry in this list.
    SocialFactsService,
    RapidApiProvider,
    {
      provide: CapabilityCollector,
      useFactory: (facts: SocialFactsService, rapidapi: RapidApiProvider) =>
        new CapabilityCollector(facts, [rapidapi as CapabilityProvider]),
      inject: [SocialFactsService, RapidApiProvider],
    },
  ],
  exports: [ProviderOrchestrator, ProviderRegistryService, PlatformRegistry, AdapterOrchestrator, ScrapingKeyPool, ScrapingPoolsService, ScrapingPoolNotifier, ScrapingPoolStatisticsService, ScraperClient, AccountCollectorService, PostCollectorService, SocialSpendService, SocialSweepService, SocialFactsService, RapidApiProvider, CapabilityCollector],
})
export class SocialModule {}
