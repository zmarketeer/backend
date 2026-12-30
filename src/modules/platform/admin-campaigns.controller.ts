import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodPipe } from '../../common/zod.js';
import {
  markSettlementPaidSchema,
  reverseSettlementSchema,
  settlementLedgerSchema,
  settlementRowSchema,
  voidSettlementSchema,
} from '../campaigns/settlements.schema.js';
import { AdminCampaignsService, CAMPAIGN_STATUS_VALUES, coverageReviewSchema } from './admin-campaigns.service.js';
import { AdminSettlementsService } from './admin-settlements.service.js';
import { pageQuerySchema } from './admin.service.js';

const coverageMetricsSchema = z.object({
  views: z.number().int().nonnegative().nullable().optional(),
  likes: z.number().int().nonnegative().nullable().optional(),
  comments: z.number().int().nonnegative().nullable().optional(),
  note: z.string().max(500).nullable().optional(),
});

const adminCampaignRow = z.object({
  id: z.string().uuid(),
  name: z.string(),
  status: z.string(),
  budget: z.number().nullable(),
  currency: z.string().length(3),
  startsOn: z.string(),
  endsOn: z.string(),
  brandName: z.string(),
  organizationName: z.string(),
  invitationCount: z.number().int(),
  pendingCoverages: z.number().int(),
  decisionReason: z.string().nullable(),
});

const adminCoverageRow = z.object({
  id: z.string().uuid(),
  platform: z.string(),
  format: z.string(),
  url: z.string().nullable(),
  status: z.string(),
  superseded: z.boolean(),
  feedback: z.string().nullable(),
  views: z.number().int().nullable(),
  likes: z.number().int().nullable(),
  comments: z.number().int().nullable(),
  metricsReadAt: z.coerce.date().nullable(),
  metricsNote: z.string().nullable(),
  // The archive's own state (WORK.md items 26-31): its three states, when it last tried and why it did not finish,
  // and whether the platform confirmed the post is gone. Kept apart from the review status above, because a post
  // whose media never arrived is still approved work.
  shares: z.number().int().nullable(),
  saves: z.number().int().nullable(),
  mediaArchiveStatus: z.string(),
  archivedAt: z.coerce.date().nullable(),
  archiveNote: z.string().nullable(),
  isDeletedOnPlatform: z.boolean(),
  deletedDetectedAt: z.coerce.date().nullable(),
  createdAt: z.coerce.date(),
  reviewedAt: z.coerce.date().nullable(),
  influencerName: z.string(),
  campaignName: z.string(),
  brandName: z.string(),
  branchName: z.string().nullable(),
});

// `organizationId` is here because the clients row cannot ask for a client's campaigns any other way: the
// relationship exists on every campaign through its brand, and the console's only route to it was to page the
// whole platform and filter in the browser. Filtering where the rows are read is also the only way the total
// can mean the client's total rather than everybody's.
// `status` takes one of the nine real statuses or one of the two group tokens (`live`, `finished`). It used to be a
// bare string, and a value the service did not recognise was dropped silently: `status=live` returned the whole
// platform's campaigns with the screen still drawing its filter chip. A list that looks like a working list is the
// hardest kind of wrong to notice, so an unknown value is refused by name instead.
const campaignQuery = pageQuerySchema.extend({
  status: z.enum(CAMPAIGN_STATUS_VALUES).optional(),
  organizationId: z.string().uuid().optional(),
});
const coverageQuery = pageQuerySchema.extend({
  status: z.string().optional(),
  platform: z.string().optional(),
  influencerId: z.string().uuid().optional(),
  // The campaign page draws «تغطيات هذه الحملة», so the queue has to be able to answer for one campaign. The
  // console was sending this and the schema ignored it: a key a schema does not name is dropped, so every
  // campaign read the platform's whole queue and three pages showed the same count.
  campaignId: z.string().uuid().optional(),
});

@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('PLATFORM_ADMIN')
@Controller('v1/admin')
export class AdminCampaignsController {
  constructor(
    private readonly campaignsSvc: AdminCampaignsService,
    private readonly settlementsSvc: AdminSettlementsService,
  ) {}

  @ZodApi({
    summary: 'One page of campaigns, with the total',
    query: campaignQuery,
    response: z.object({ items: z.array(adminCampaignRow), page: z.number().int(), pageSize: z.number().int(), total: z.number().int() }),
  })
  @Get('campaigns')
  campaigns(@Query(new ZodPipe(campaignQuery)) query: z.infer<typeof campaignQuery>) {
    return this.campaignsSvc.campaigns(query);
  }

  @ZodApi({
    summary: 'One campaign: its own row, its types and its branches, with the list counts',
    response: z.object({
      id: z.string().uuid(),
      /** The code the console prints: «CMP-» and a number, assigned once and stored. */
      code: z.string(),
      name: z.string(),
      status: z.string(),
      decisionReason: z.string().nullable(),
      startsOn: z.string().nullable(),
      endsOn: z.string().nullable(),
      currency: z.string(),
      budget: z.number().int().nullable(),
      brief: z.string().nullable(),
      landingUrl: z.string().nullable(),
      paymentModel: z.string().nullable(),
      compensation: z.string(),
      amountPerInfluencer: z.number().int().nullable(),
      createdAt: z.coerce.date(),
      brandName: z.string(),
      organizationName: z.string(),
      invitationCount: z.number().int(),
      pendingCoverages: z.number().int(),
      types: z.array(z.string()),
      /**
       * The countries the campaign runs in, read from its branches. One entry today, because the create path refuses a
       * campaign that spans two; a list because the screen draws a list and the rule is the create path's, not the
       * model's.
       */
      targetCountries: z.array(z.object({ code: z.string(), name: z.string(), nameEn: z.string().nullable() })),
      /**
       * The platforms the campaign asks for, from the deliverables it was authored with. Empty on a campaign written
       * before deliverables existed: an empty list is that campaign's answer, not a failure to read one.
       */
      approvedPlatforms: z.array(z.string()),
      /** Who at the platform answers for this brand. Null when nobody has been assigned. */
      accountManager: z.object({ id: z.string().uuid(), name: z.string(), email: z.string() }).nullable(),
      branches: z.array(z.object({ id: z.string().uuid(), name: z.string(), city: z.string().nullable() })),
      topInfluencers: z.object({
        items: z.array(
          z.object({
            influencerId: z.string().uuid(),
            displayName: z.string(),
            approvedCoverages: z.number().int(),
            platforms: z.array(z.string()),
            clicks: z.number().int(),
          }),
        ),
        total: z.number().int(),
        limit: z.number().int(),
      }),
    }),
  })
  @Get('campaigns/:id')
  campaign(@Param('id', ParseUUIDPipe) id: string) {
    return this.campaignsSvc.campaign(id);
  }

  @ZodApi({
    summary: "One campaign's settlement ledger: the rows and the totals above them",
    response: settlementLedgerSchema,
  })
  @Get('campaigns/:id/settlements')
  settlements(@Param('id', ParseUUIDPipe) id: string) {
    return this.settlementsSvc.settlements(id);
  }

  @ZodApi({
    summary: "One campaign's invitations, with the moment each agreement was accepted",
    response: z.object({
      items: z.array(
        z.object({
          id: z.string().uuid(),
          status: z.string(),
          executionStatus: z.string(),
          offerNet: z.number().int().nullable(),
          acceptedAt: z.coerce.date().nullable(),
          visitAt: z.coerce.date().nullable(),
          checkedInAt: z.coerce.date().nullable(),
          expiresAt: z.coerce.date().nullable(),
          createdAt: z.coerce.date(),
          influencerId: z.string().uuid(),
          influencerName: z.string(),
          branchName: z.string().nullable(),
          coverageCount: z.number().int(),
        }),
      ),
      total: z.number().int(),
    }),
  })
  @Get('campaigns/:id/invitations')
  campaignInvitations(@Param('id', ParseUUIDPipe) id: string) {
    return this.campaignsSvc.campaignInvitations(id);
  }

  @ZodApi({
    summary: 'Mark a payable settlement paid. One row, one payment; a second attempt is a conflict',
    body: markSettlementPaidSchema,
    response: settlementRowSchema,
  })
  @Post('settlements/:id/mark-paid')
  markSettlementPaid(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(markSettlementPaidSchema)) body: z.infer<typeof markSettlementPaidSchema>,
    @Req() req: any,
  ) {
    return this.settlementsSvc.markSettlementPaid(id, req.user.id, body);
  }

  @ZodApi({
    summary: 'Reverse a payment: the paid row stays as it was and a new payable row owes the amount again',
    body: reverseSettlementSchema,
    response: settlementRowSchema,
  })
  @Post('settlements/:id/reverse')
  reverseSettlement(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(reverseSettlementSchema)) body: z.infer<typeof reverseSettlementSchema>,
    @Req() req: any,
  ) {
    return this.settlementsSvc.reverseSettlement(id, req.user.id, body);
  }

  @ZodApi({
    summary: 'Void a settlement that will never be paid, with the reason a person reads',
    body: voidSettlementSchema,
    response: settlementRowSchema,
  })
  @Post('settlements/:id/void')
  voidSettlement(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(voidSettlementSchema)) body: z.infer<typeof voidSettlementSchema>,
    @Req() req: any,
  ) {
    return this.settlementsSvc.voidSettlement(id, req.user.id, body);
  }

  @ZodApi({
    summary: 'One page of the coverage moderation queue, with the total',
    query: coverageQuery,
    response: z.object({ items: z.array(adminCoverageRow), page: z.number().int(), pageSize: z.number().int(), total: z.number().int() }),
  })
  @Get('coverages')
  coverages(@Query(new ZodPipe(coverageQuery)) query: z.infer<typeof coverageQuery>) {
    return this.campaignsSvc.coverages(query);
  }

  @ZodApi({
    summary: 'The archived copy of a post, with a signed link per stored file',
    response: z.object({
      coverageId: z.string().uuid(),
      status: z.string(),
      state: z.string(),
      archivedAt: z.coerce.date().nullable(),
      attemptedAt: z.coerce.date().nullable(),
      note: z.string().nullable(),
      deleted: z.boolean(),
      deletedAt: z.coerce.date().nullable(),
      snapshot: z.any().nullable(),
      media: z.array(z.object({ key: z.string(), type: z.string(), url: z.string(), expiresAt: z.coerce.date() })),
    }),
  })
  @Get('coverages/:id/archive')
  coverageArchive(@Param('id', ParseUUIDPipe) id: string) {
    return this.campaignsSvc.coverageArchive(id);
  }

  @ZodApi({ summary: 'Moderate a coverage', body: coverageReviewSchema, response: adminCoverageRow })
  @Patch('coverages/:id')
  reviewCoverage(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(coverageReviewSchema)) body: z.infer<typeof coverageReviewSchema>,
  ) {
    return this.campaignsSvc.reviewCoverage(id, body, req.user.id);
  }

  @ZodApi({
    summary: 'Record the post counters read from a coverage URL (temporary, until the collector exists)',
    body: coverageMetricsSchema,
    response: z.object({
      id: z.string().uuid(),
      views: z.number().int().nullable(),
      likes: z.number().int().nullable(),
      comments: z.number().int().nullable(),
      metricsReadAt: z.coerce.date().nullable(),
      metricsNote: z.string().nullable(),
    }),
  })
  @Post('coverages/:id/metrics')
  coverageMetrics(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(coverageMetricsSchema)) body: z.infer<typeof coverageMetricsSchema>,
  ) {
    return this.campaignsSvc.recordCoverageMetrics(id, body);
  }
}
