import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { BrandRoles, BrandWorkspaceGuard } from '../brands/brand-workspace.guard.js';
import { InfluencersService } from '../influencers/influencers.service.js';
import { COVERAGE_PLATFORMS, CoveragesService, coverageCommentSchema, reviewSchema, submitSchema } from './coverages.service.js';

/** A coverage as the brand review queue shows it: who, which campaign, what was published. */
const reviewQueueItemSchema = z.object({
  id: z.string().uuid(),
  invitationId: z.string().uuid(),
  influencerId: z.string().uuid(),
  influencerName: z.string(),
  campaignId: z.string().uuid(),
  campaignName: z.string(),
  platform: z.string(),
  format: z.string(),
  deliverableKey: z.string(),
  supersedesId: z.string().uuid().nullable(),
  /** True when a later submission for the same deliverable replaced this row. */
  superseded: z.boolean(),
  url: z.string().nullable(),
  status: z.string(),
  feedback: z.string().nullable(),
  createdAt: z.coerce.date(),
});

/**
 * The queue's filters plus the page. `page` and `pageSize` are bounded here, so a caller cannot ask
 * for the whole brand in one response and call it a page.
 */
const coveragePageQuery = z.object({
  status: z.enum(['PENDING', 'APPROVED', 'REVISION_REQUESTED', 'REJECTED']).optional(),
  campaignId: z.string().uuid().optional(),
  platform: z.enum(COVERAGE_PLATFORMS).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

/** One page of the queue. `total` counts every row the filter matches, not the rows in `items`. */
const coveragePageSchema = z.object({
  items: z.array(reviewQueueItemSchema),
  page: z.number().int(),
  pageSize: z.number().int(),
  total: z.number().int(),
  facets: z.array(z.object({ platform: z.string(), count: z.number().int() })),
});

/** A coverage as the influencer sees it, with the reviewer's decision and feedback. */
const influencerCoverageSchema = z.object({
  id: z.string().uuid(),
  invitationId: z.string().uuid(),
  platform: z.string(),
  format: z.string(),
  deliverableKey: z.string(),
  supersedesId: z.string().uuid().nullable(),
  url: z.string().nullable(),
  mediaKey: z.string().nullable(),
  status: z.string(),
  feedback: z.string().nullable(),
  // Null means the post has not been read, never zero. metricsNote says why when a read failed.
  views: z.number().int().nullable(),
  likes: z.number().int().nullable(),
  comments: z.number().int().nullable(),
  metricsReadAt: z.coerce.date().nullable(),
  metricsNote: z.string().nullable(),
  reviewedAt: z.coerce.date().nullable(),
  reviewedBy: z.string().uuid().nullable(),
  createdAt: z.coerce.date(),
});

@ApiTags('brand')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Brand-Id', required: true })
@UseGuards(BrandWorkspaceGuard)
@Controller('v1/brand/coverages')
export class BrandCoveragesController {
  constructor(private readonly coverages: CoveragesService) {}

  @ZodApi({
    summary: 'One page of the coverage queue, with the total the filter matches',
    query: coveragePageQuery,
    response: coveragePageSchema,
  })
  @Get('search')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  hubPage(@Req() req: any, @Query(new ZodPipe(coveragePageQuery)) query: z.infer<typeof coveragePageQuery>) {
    return this.coverages.hubPage(
      req.brand,
      { page: query.page, pageSize: query.pageSize },
      query.status,
      query.campaignId,
      query.platform,
    );
  }

  @ZodApi({ summary: 'Approve, request a revision or reject a coverage', body: reviewSchema, response: reviewQueueItemSchema })
  @Patch(':id')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  review(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(reviewSchema)) body: any) {
    return this.coverages.review(req.brand, id, body, req.user?.id);
  }

  @ZodApi({ summary: 'The comment thread on one coverage', response: z.array(coverageCommentSchema.extend({ id: z.string().uuid(), coverageId: z.string().uuid(), authorKind: z.string(), authorName: z.string(), createdAt: z.coerce.date() })) })
  @Get(':id/comments')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  comments(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.coverages.comments(req.brand, id);
  }

  @ZodApi({ summary: 'Add a comment to a coverage without changing its status', body: coverageCommentSchema, response: coverageCommentSchema.extend({ id: z.string().uuid(), coverageId: z.string().uuid(), authorKind: z.string(), authorName: z.string(), createdAt: z.coerce.date() }) })
  @Post(':id/comments')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  addComment(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(coverageCommentSchema)) body: z.infer<typeof coverageCommentSchema>) {
    return this.coverages.addComment(req.brand, id, body, req.user?.id);
  }
}

@ApiTags('influencer')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('INFLUENCER')
@Controller('v1/influencer')
export class InfluencerCoveragesController {
  constructor(
    private readonly coverages: CoveragesService,
    private readonly influencers: InfluencersService,
  ) {}

  @ZodApi({ summary: 'Submit a published content URL for an accepted invitation', body: submitSchema, response: influencerCoverageSchema })
  @Post('invitations/:id/coverages')
  async submit(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(submitSchema)) body: any) {
    const me = await this.influencers.requireByUserId(req.user.id);
    return this.coverages.submit(me.id, id, body);
  }

  @ZodApi({ summary: 'Coverages of one invitation, with review feedback', response: { schema: influencerCoverageSchema, isArray: true } })
  @Get('invitations/:id/coverages')
  async list(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    const me = await this.influencers.requireByUserId(req.user.id);
    return this.coverages.listForInvitation(me.id, id);
  }
}
