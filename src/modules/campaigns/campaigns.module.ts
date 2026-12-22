import { Global, Module } from '@nestjs/common';
import { BrandCoveragesController, InfluencerCoveragesController } from '../coverages/coverages.controller.js';
import { CoveragesService } from '../coverages/coverages.service.js';
import { ReportsController } from '../reports/reports.controller.js';
import { ReportsService } from '../reports/reports.service.js';
import { CampaignMetricsService } from './campaign-metrics.service.js';
import { CampaignPricingService } from './campaign-pricing.service.js';
import { CampaignTopupsService } from './campaign-topups.service.js';
import { BranchOpsController, CampaignsController } from './campaigns.controller.js';
import { CampaignsService } from './campaigns.service.js';
import { InfluencerInvitationsController } from './influencer-invitations.controller.js';
import { InfluencerInvitationsService } from './influencer-invitations.service.js';
import { InvitationsService } from './invitations.service.js';
import { AdminCampaignReviewController, AdminPaymentsController, BrandPaymentsController, BrandPaymentSummariesController } from './payments.controller.js';
import { PaymentsService } from './payments.service.js';
import { TrackingController } from './tracking.controller.js';
import { VisitsService } from './visits.service.js';

@Global()
@Module({
  controllers: [
    CampaignsController,
    BrandPaymentsController,
    BrandPaymentSummariesController,
    AdminPaymentsController,
    AdminCampaignReviewController,
    BranchOpsController,
    TrackingController,
    InfluencerInvitationsController,
    BrandCoveragesController,
    InfluencerCoveragesController,
    ReportsController,
  ],
  providers: [
    CampaignMetricsService,
    VisitsService,
    InvitationsService,
    CampaignsService,
    InfluencerInvitationsService,
    CampaignPricingService,
    CampaignTopupsService,
    PaymentsService,
    CoveragesService,
    ReportsService,
  ],
  exports: [
    CampaignMetricsService,
    VisitsService,
    InvitationsService,
    CampaignsService,
    InfluencerInvitationsService,
    CampaignPricingService,
    CampaignTopupsService,
    PaymentsService,
    CoveragesService,
    ReportsService,
  ],
})
export class CampaignsModule {}
