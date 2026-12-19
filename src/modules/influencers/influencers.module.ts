import { Global, Module } from '@nestjs/common';
import { BrandInfluencerGroupsController } from './influencer-groups.controller.js';
import { InfluencerGroupsService } from './influencer-groups.service.js';
import { BrandInfluencersController, InfluencerMeController } from './influencers.controller.js';
import { InfluencersService } from './influencers.service.js';
import { BrandSavedFiltersController } from './saved-filters.controller.js';
import { SavedFiltersService } from './saved-filters.service.js';
import { AdminVerificationController, InfluencerVerificationController } from './verification.controller.js';
import { VerificationService } from './verification.service.js';

@Global()
@Module({
  controllers: [
    BrandInfluencersController,
    BrandInfluencerGroupsController,
    BrandSavedFiltersController,
    InfluencerMeController,
    InfluencerVerificationController,
    AdminVerificationController,
  ],
  providers: [InfluencersService, InfluencerGroupsService, SavedFiltersService, VerificationService],
  exports: [InfluencersService, InfluencerGroupsService, SavedFiltersService, VerificationService],
})
export class InfluencersModule {}
