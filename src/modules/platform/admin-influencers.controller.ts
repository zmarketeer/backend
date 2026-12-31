import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodPipe } from '../../common/zod.js';
import { adminInfluencerDetailSchema } from '../influencers/influencers.controller.js';
import { InfluencersService } from '../influencers/influencers.service.js';
import { AdminInfluencersService, influencerPatchSchema, influencerRejectSchema } from './admin-influencers.service.js';
import { pageQuerySchema } from './admin.service.js';

export const adminInfluencerRow = z.object({
  id: z.string().uuid(),
  displayName: z.string(),
  isActive: z.boolean().nullable(),
  countryCode: z.string().length(2),
  city: z.string().nullable(),
  bio: z.string().nullable(),
  gender: z.string().nullable(),
  birthYear: z.number().int().nullable(),
  categories: z.array(z.string()),
  contentProfile: z.array(z.string()),
  tier: z.string().nullable(),
  // The row is the directory shape, and this is what the two routes behind it select. It used to promise eight
  // licence fields no query ever selected - the #657 shape, a document a client believes in and a value that is
  // always undefined. The licence itself, document key included, is the `/detail` read's job; the review pane
  // opens that one when it needs the scan. `tierFollowers` and `engagementRate` are the two numbers `tier` is
  // computed from, and the wire has always sent them.
  licenseStatus: z.string(),
  licenseNumber: z.string().nullable(),
  isVerified: z.boolean(),
  isVisible: z.boolean(),
  approvalStatus: z.enum(['PENDING', 'APPROVED', 'REJECTED']),
  reviewedAt: z.coerce.date().nullable(),
  rejectionReason: z.string().nullable(),
  ratePerCampaignNet: z.number().int().nullable(),
  rateCurrency: z.string().length(3),
  followers: z.number().int(),
  tierFollowers: z.number().int(),
  engagementRate: z.number().nullable(),
  createdAt: z.coerce.date(),
  accounts: z.array(z.object({ platform: z.string(), handle: z.string(), followers: z.number().int() })),
});

/**
 * The directory row plus the follower band its chip draws.
 *
 * Kept apart from `adminInfluencerRow` because that schema is also the declared response of the three write routes,
 * whose payloads are a different shape already (they answer the updated row, not the directory row). Adding the band
 * there would promise a field on routes that cannot answer it; correcting those three is its own card.
 */
export const adminInfluencerListRow = adminInfluencerRow.extend({
  /** The band she is in on her largest verified channel, independent of the list's filters, or null when no band contains her. */
  followerBand: z
    .object({ name: z.string(), labelAr: z.string(), minFollowers: z.number(), maxFollowers: z.number().nullable() })
    .nullable(),
});

const listQuery = pageQuerySchema.extend({
  q: z.string().max(120).optional(),
  licenseStatus: z.string().optional(),
  isVerified: z.enum(['true', 'false']).optional(),
  approvalStatus: z.enum(['PENDING', 'APPROVED', 'REJECTED']).optional(),
  contentProfile: z.string().optional(),
  platform: z.string().optional(),
  /** The tier name the row carries. The list of names is the `tiers` setting, which the screen already reads. */
  tier: z.string().max(60).optional(),
  /**
   * The follower band the row's chip carries, from the `followerBands` setting: her largest verified channel, the same
   * value the chip draws whatever other filters are set, so the rows a filter returns are exactly the rows showing
   * that band. A name that matches no band returns no rows rather than everything.
   */
  followerBand: z.string().max(60).optional(),
  /**
   * A country code, either case. Unlike the country route - where a lower-case code would store a second key for
   * one country - a filter writes nothing: the caller is asking which rows match, and answering "none" to `eg`
   * when Egypt is full of influencers is a wrong answer to the question that was asked.
   */
  countryCode: z
    .string()
    .regex(/^[A-Za-z]{2}$/, 'A country code is two letters')
    .transform((code) => code.toUpperCase())
    .optional(),
});

@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('PLATFORM_ADMIN')
@Controller('v1/admin')
export class AdminInfluencersController {
  constructor(
    private readonly influencersSvc: AdminInfluencersService,
    private readonly profiles: InfluencersService,
  ) {}

  @ZodApi({
    summary: 'Influencer directory, paged and filterable',
    query: listQuery,
    response: z.object({ items: z.array(adminInfluencerListRow), page: z.number().int(), pageSize: z.number().int(), total: z.number().int() }),
  })
  @Get('influencers')
  influencers(@Query(new ZodPipe(listQuery)) query: z.infer<typeof listQuery>) {
    return this.influencersSvc.influencers(query);
  }

  @ZodApi({
    summary: 'One influencer in the brand profile shape: accounts, 15-day series, forecast and lookalikes',
    response: adminInfluencerDetailSchema,
  })
  @Get('influencers/:id/detail')
  influencerDetail(@Param('id', ParseUUIDPipe) id: string) {
    return this.profiles.detail(null, id);
  }

  @ZodApi({ summary: 'One influencer, for the verification review pane', response: adminInfluencerListRow })
  @Get('influencers/:id')
  influencer(@Param('id', ParseUUIDPipe) id: string) {
    return this.influencersSvc.influencerById(id);
  }

  @ZodApi({ summary: 'Verify, license or hide an influencer', body: influencerPatchSchema, response: adminInfluencerRow })
  @Patch('influencers/:id')
  updateInfluencer(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(influencerPatchSchema)) body: z.infer<typeof influencerPatchSchema>,
  ) {
    return this.influencersSvc.updateInfluencer(id, body, req.user.id);
  }

  @ZodApi({ summary: 'Approve a self-signed-up influencer, which puts her in front of advertisers', response: adminInfluencerRow })
  @Post('influencers/:id/approve')
  approveInfluencer(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.influencersSvc.approveInfluencer(id, req.user.id);
  }

  @ZodApi({
    summary: 'Refuse a self-signed-up influencer, with the reason she is shown',
    body: influencerRejectSchema,
    response: adminInfluencerRow,
  })
  @Post('influencers/:id/reject')
  rejectInfluencer(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(influencerRejectSchema)) body: z.infer<typeof influencerRejectSchema>,
  ) {
    return this.influencersSvc.rejectInfluencer(id, body, req.user.id);
  }
}
