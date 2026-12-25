import { BadRequestException, Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, Req, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { FileInterceptor } from '@nestjs/platform-express';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { BrandRoles, BrandWorkspaceGuard } from '../brands/brand-workspace.guard.js';
import { InfluencersService } from '../influencers/influencers.service.js';
import { COVERAGE_PLATFORMS, CoveragesService, coverageCommentSchema, reviewSchema, submitSchema } from './coverages.service.js';
import { UPLOAD_BODY_CEILING_BYTES } from '../storage/storage.service.js';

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
  /** Set when the deliverable is an uploaded file rather than a published link; the console reads it through
   *  the media endpoint, which signs a link rather than exposing a path. */
  mediaKey: z.string().nullable(),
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
  /**
   * How long a review takes over the last 30 days, counted by review time.
   *
   * `averageHours` is null when nothing was reviewed in the window, with `reviewed: 0` beside it: a zero would read
   * as instant, and a figure built from older rows would answer a period nobody asked about.
   */
  reviewDuration: z.object({
    windowDays: z.number().int(),
    reviewed: z.number().int(),
    averageHours: z.number().nullable(),
  }),
  /**
   * «متوسط وقت المراجعة» for the card: how long reviews take, and what the figure rests on.
   *
   * `basis` says whose reviews were averaged - this brand's own, or every brand on the platform when the brand's own
   * queue is too thin to answer with. `samples` travels with the average so the screen can state it, and
   * `averageMinutes` is null below the floor rather than a mean over one or two reviews.
   */
  reviewEstimate: z.object({
    basis: z.enum(['brand', 'platform']),
    windowDays: z.number().int(),
    samples: z.number().int(),
    averageMinutes: z.number().nullable(),
  }),
});

/** Where the app puts one file of a coverage: what it is, and how big, before it uploads. */
export const mediaTicketBody = z.object({
  contentType: z.string().trim().min(3).max(80),
  // The schema refuses the absurd; the setting decides the real ceiling at the moment of the upload.
  byteSize: z.coerce.number().int().min(1).max(UPLOAD_BODY_CEILING_BYTES),
});

export const mediaTicketSchema = z.object({
  url: z.string(),
  key: z.string(),
  method: z.literal('PUT'),
  expiresAt: z.coerce.date(),
  maxBytes: z.number().int(),
  allowedTypes: z.array(z.string()),
});

/** A short-lived signed link to one coverage file. Never a permanent one, never a public path. */
export const mediaUrlSchema = z.object({
  url: z.string(),
  key: z.string(),
  method: z.literal('GET'),
  expiresAt: z.coerce.date(),
  public: z.boolean(),
});

/**
 * The archive of one coverage: what the platform published, and what we kept (WORK.md items 26-31).
 *
 * `status` is the archive's own three states - NOT_ARCHIVED, ARCHIVED, FAILED - and is not the review status on the
 * row beside it: a post whose media never arrived is still approved work. `deleted` says the platform confirmed the
 * post is gone, and `note` says why an archive did not finish, because a coverage that stops being archived has to
 * be able to say why.
 */
const coverageArchiveSchema = z.object({
  coverageId: z.string().uuid(),
  status: z.string(),
  /** What a screen says: the column's three states, plus NO_PROVIDER when no provider can read a post here. */
  state: z.string(),
  archivedAt: z.coerce.date().nullable(),
  attemptedAt: z.coerce.date().nullable(),
  note: z.string().nullable(),
  deleted: z.boolean(),
  deletedAt: z.coerce.date().nullable(),
  snapshot: z.any().nullable(),
  media: z.array(mediaUrlSchema.extend({ type: z.string() })),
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
@ApiHeader({ name: 'X-Brand-Id', required: false, description: 'Optional restatement of the brand the session is signed in to; the token decides' })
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
    return this.coverages.hubPage(req.brand, {
      page: query.page,
      pageSize: query.pageSize,
      status: query.status,
      campaignId: query.campaignId,
      platform: query.platform,
    });
  }

  @ZodApi({ summary: 'Approve, request a revision or reject a coverage', body: reviewSchema, response: reviewQueueItemSchema })
  @Patch(':id')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  review(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(reviewSchema)) body: any) {
    return this.coverages.review(req.brand, id, body, req.user?.id);
  }

  @ZodApi({ summary: 'A short-lived signed link to the file this coverage was submitted with', response: mediaUrlSchema })
  @Get(':id/media')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  media(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.coverages.mediaUrlForBrand(req.brand, id);
  }

  @ZodApi({ summary: 'The archived copy of the post behind this coverage, and a signed link per stored file', response: coverageArchiveSchema })
  @Get(':id/archive')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  archive(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.coverages.archiveForBrand(req.brand, id);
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

  @ZodApi({ summary: 'Where to upload one file of a coverage for this invitation', body: mediaTicketBody, response: mediaTicketSchema })
  @Post('invitations/:id/coverages/media')
  async presignMedia(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(mediaTicketBody)) body: z.infer<typeof mediaTicketBody>) {
    const me = await this.influencers.requireByUserId(req.user.id);
    return this.coverages.presignMedia(me.id, id, body);
  }

  /**
   * The file itself, posted here and written by the server.
   *
   * This is the door the web app uses: it talks to the API, which holds the object credential, and no
   * bucket CORS rule is needed because nothing is written from the browser. The presigned ticket above
   * stays for a native client, which has no such restriction.
   */
  @ZodApi({
    summary: 'Upload one coverage file; the server writes it to object storage',
    multipart: { field: 'file' },
    response: z.object({ key: z.string(), bytes: z.number().int() }),
  })
  @Post('invitations/:id/coverages/media/object')
  // The body guard is the schema's ceiling, not the current setting: multer's limit is fixed when the
  // route is built, and the setting itself is enforced in the service, with the sentence that names it.
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: UPLOAD_BODY_CEILING_BYTES } }))
  async uploadMedia(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @UploadedFile() file: any) {
    const me = await this.influencers.requireByUserId(req.user.id);
    if (!file?.buffer?.length) throw new BadRequestException('No file was sent in the "file" field');
    return this.coverages.uploadMediaObject(me.id, id, {
      contentType: String(file.mimetype ?? 'application/octet-stream'),
      bytes: file.buffer,
    });
  }

  @ZodApi({ summary: 'A short-lived signed link to her own coverage file', response: mediaUrlSchema })
  @Get('coverages/:id/media')
  async media(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    const me = await this.influencers.requireByUserId(req.user.id);
    return this.coverages.mediaUrlForInfluencer(me.id, id);
  }

  @ZodApi({ summary: 'The archived copy of my post, and a signed link per stored file', response: coverageArchiveSchema })
  @Get('coverages/:id/archive')
  async archive(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    const me = await this.influencers.requireByUserId(req.user.id);
    return this.coverages.archiveForInfluencer(me.id, id);
  }

  @ZodApi({ summary: 'Coverages of one invitation, with review feedback', response: { schema: influencerCoverageSchema, isArray: true } })
  @Get('invitations/:id/coverages')
  async list(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    const me = await this.influencers.requireByUserId(req.user.id);
    return this.coverages.listForInvitation(me.id, id);
  }
}
