import { Global, Module } from '@nestjs/common';
import { BrandCoveragesController, InfluencerCoveragesController } from '../coverages/coverages.controller.js';
import { CoveragesService } from '../coverages/coverages.service.js';
import { ReportsController } from '../reports/reports.controller.js';
import { ReportsService } from '../reports/reports.service.js';
import { SocialModule } from '../social/social.module.js';
import { BrandSnapshotsService } from './brand-snapshots.service.js';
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
  // The brand's follower count comes from the same orchestrator and registry the influencer reads use, so the
  // campaign transitions can capture a snapshot without a second fetch client (WORK.md item 25).
  imports: [SocialModule],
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
    BrandSnapshotsService,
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
