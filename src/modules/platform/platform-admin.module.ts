import { Module } from '@nestjs/common';
import { SocialModule } from '../social/social.module.js';
import { ScrapingAccountsController } from '../scraping-accounts/scraping-accounts.controller.js';
import { ScrapingAccountsService } from '../scraping-accounts/scraping-accounts.service.js';
import { ScrapingPoolsAdminService } from '../scraping-accounts/scraping-pools-admin.service.js';
import { ScrapingPoolsController } from '../scraping-accounts/scraping-pools.controller.js';
import { ScrapingWorkersController } from '../scraping-accounts/scraping-workers.controller.js';
import { ScrapingWorkersService } from '../scraping-accounts/scraping-workers.service.js';
import { AdminCampaignsController } from './admin-campaigns.controller.js';
import { AdminCampaignsService } from './admin-campaigns.service.js';
import { AdminInfluencersController } from './admin-influencers.controller.js';
import { AdminInfluencersService } from './admin-influencers.service.js';
import { AdminOpsController } from './admin-ops.controller.js';
import { AdminOpsService } from './admin-ops.service.js';
import { AdminOrganizationsController } from './admin-organizations.controller.js';
import { AdminOrganizationsService } from './admin-organizations.service.js';
import { AdminSettingsController } from './admin-settings.controller.js';
import { AdminTaxonomiesController } from './admin-taxonomies.controller.js';
import { AdminSettlementsService } from './admin-settlements.service.js';
import { AdminService } from './admin.service.js';
import { TaxonomyUsageService } from './taxonomy-usage.service.js';
import { WorkerQueuesService } from './worker-queues.service.js';

@Module({
  imports: [SocialModule],
  controllers: [
    AdminOrganizationsController,
    AdminInfluencersController,
    AdminCampaignsController,
    AdminSettingsController,
    AdminTaxonomiesController,
    AdminOpsController,
    ScrapingAccountsController,
    ScrapingPoolsController,
    ScrapingWorkersController,
  ],
  providers: [
    AdminOrganizationsService,
    AdminInfluencersService,
    AdminCampaignsService,
    AdminSettlementsService,
    AdminOpsService,
    TaxonomyUsageService,
    AdminService,
    ScrapingAccountsService,
    ScrapingPoolsAdminService,
    ScrapingWorkersService,
    WorkerQueuesService,
  ],
  exports: [AdminService],
})
export class PlatformAdminModule {}
