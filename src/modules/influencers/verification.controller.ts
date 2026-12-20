import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { VerificationService, myVerificationSchema } from './verification.service.js';

const requestSchema = z.object({ note: z.string().trim().max(500).optional() });

const queueQuery = z.object({
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED']).default('PENDING'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

const queueRowSchema = z.object({
  id: z.string().uuid(),
  influencerId: z.string().uuid(),
  displayName: z.string(),
  // The two chips the queue draws without opening her profile: where she is, and where she publishes.
  // They travel on the row because a queue of twenty rows would otherwise be twenty profile reads.
  countryCode: z.string().nullable(),
  platforms: z.array(z.string()),
  note: z.string().nullable(),
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED']),
  requestedAt: z.coerce.date(),
  decidedAt: z.coerce.date().nullable(),
  decisionReason: z.string().nullable(),
  decidedByName: z.string().nullable(),
  isVerified: z.boolean(),
});

const decisionSchema = z.object({
  id: z.string().uuid(),
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED']),
  decidedAt: z.coerce.date().nullable(),
  decisionReason: z.string().nullable(),
  isVerified: z.boolean(),
});

/** Her own ask to be verified. */
@ApiTags('influencer')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('INFLUENCER')
@Controller('v1/influencer/verification')
export class InfluencerVerificationController {
  constructor(private readonly verification: VerificationService) {}

  @ZodApi({ summary: 'The badge, whether she may ask, and her newest request with its reason', response: myVerificationSchema })
  @Get()
  mine(@Req() req: any) {
    return this.verification.mine(req.user.id);
  }

  @ZodApi({
    summary: 'Ask to be verified',
    body: requestSchema,
    response: z.object({ id: z.string().uuid(), status: z.enum(['PENDING', 'APPROVED', 'REJECTED']), requestedAt: z.coerce.date() }),
  })
  @Post('request')
  request(@Req() req: any, @Body(new ZodPipe(requestSchema)) body: z.infer<typeof requestSchema>) {
    return this.verification.request(req.user.id, body.note);
  }
}

/** The platform's review of those requests. */
@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('PLATFORM_ADMIN')
@Controller('v1/admin/verification-requests')
export class AdminVerificationController {
  constructor(private readonly verification: VerificationService) {}

  @ZodApi({
    summary: 'Verification requests awaiting review, newest first',
    query: queueQuery,
    response: z.object({
      items: z.array(queueRowSchema),
      total: z.number().int(),
      page: z.number().int(),
      pageSize: z.number().int(),
    }),
  })
  @Get()
  queue(@Query(new ZodPipe(queueQuery)) query: z.infer<typeof queueQuery>) {
    return this.verification.queue(query.status, query.page, query.pageSize);
  }

  /**
   * The request's score envelope, for the reviewer's panel.
   *
   * A route rather than a field on the queue row: the score is derived, and the queue reads up to twenty rows -
   * on the row it would be computed twenty times for a list that does not draw it.
   */
  @ZodApi({
    summary: "One request's score: null until the weighting is decided, with the measurements that exist",
    response: z.object({
      score: z.number().int().min(0).max(100).nullable(),
      components: z.record(z.string(), z.number().int().nullable()),
      scoredAt: z.string().nullable(),
    }),
  })
  @Get(':id/score')
  score(@Param('id', ParseUUIDPipe) id: string) {
    return this.verification.score(id);
  }

  @ZodApi({ summary: 'Approve a request, which puts the badge on the profile', response: decisionSchema })
  @Post(':id/approve')
  approve(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.verification.decide(id, req.user.id, 'APPROVED');
  }

  @ZodApi({
    summary: 'Refuse a request, with the reason she is shown',
    body: z.object({ reason: z.string().trim().min(1).max(500) }),
    response: decisionSchema,
  })
  @Post(':id/reject')
  reject(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(z.object({ reason: z.string().trim().min(1).max(500) }))) body: { reason: string }) {
    return this.verification.decide(id, req.user.id, 'REJECTED', body.reason);
  }
}
