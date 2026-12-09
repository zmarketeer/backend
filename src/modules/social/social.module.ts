import { Module } from '@nestjs/common';
import { AccountCollectorService } from './account-collector.service.js';
import { YouTubeAdapter } from './adapters/youtube.adapter.js';
import { PostCollectorService } from './post-collector.service.js';
import { PlatformRegistry, SOCIAL_ADAPTERS } from './registry.js';

/**
 * Wiring for the social collectors.
 *
 * The adapter list is the one line a new platform touches. Everything else in this module depends on
 * the port, so adding Instagram later is one adapter file and one entry here, with no change to either
 * collector, no change to a controller, and no change to a screen that reads a capability.
 */
@Module({
  providers: [
    YouTubeAdapter,
    { provide: SOCIAL_ADAPTERS, useFactory: (youtube: YouTubeAdapter) => [youtube], inject: [YouTubeAdapter] },
    PlatformRegistry,
    AccountCollectorService,
    PostCollectorService,
  ],
  exports: [PlatformRegistry, AccountCollectorService, PostCollectorService],
})
export class SocialModule {}
