import { Controller, Get, Param, ParseUUIDPipe, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { BrandRoles, BrandWorkspaceGuard, MARKETING_AND_FINANCE_ROLES } from '../brands/brand-workspace.guard.js';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { ReportsService } from './reports.service.js';

const reportSchema = z.object({
  campaign: z.object({
    id: z.string().uuid(),
    name: z.string(),
    status: z.string(),
    currency: z.string().length(3),
    budget: z.number(),
  }),
  // Null means nobody has read this campaign yet, and the screen says so instead of printing a zero. A zero
  // here is a measurement: the campaign was read and reached nobody.
  kpis: z.object({
    reach: z.number().int().nullable(),
    clicks: z.number().int().nullable(),
    couponRedemptions: z.number().int().nullable(),
    visits: z.number().int().nullable(),
    ctr: z.number().nullable(),
    redemptionRate: z.number().nullable(),
  }),
  // Where the report's figures came from, for the window: DEMO, MEASURED, MIXED, or null when there is no reading.
  // Declared here because this schema is a whitelist - a field the service computes and this shape omits never
  // reaches the wire, which is how a provenance field can exist in the API and be missing from its response.
  seriesSource: z.enum(['DEMO', 'MEASURED', 'MIXED']).nullable(),
  funnel: z.array(z.object({ status: z.string(), count: z.number().int() })),
  daily: z.array(
    z.object({
      day: z.string(),
      reach: z.number().int(),
      clicks: z.number().int(),
      couponRedemptions: z.number().int(),
      visits: z.number().int(),
      // Per day, null when the row's writer said nothing: a point is never labelled with a guess.
      source: z.enum(['DEMO', 'MEASURED', 'MIXED']).nullable(),
    }),
  ),
  topInfluencers: z.object({
    items: z.array(
      z.object({
        influencerId: z.string().uuid(),
        displayName: z.string(),
        approvedCoverages: z.number().int(),
        platforms: z.array(z.string()),
        // How many times her tracking link was opened for this campaign.
        clicks: z.number().int(),
      }),
    ),
    total: z.number().int(),
    limit: z.number().int(),
  }),
  brandSnapshots: z.object({
    before: z.object({ kind: z.string(), followers: z.number().int(), engagementRate: z.number() }).nullable(),
    after: z.object({ kind: z.string(), followers: z.number().int(), engagementRate: z.number() }).nullable(),
  }),
});

@ApiTags('brand')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Brand-Id', required: false, description: 'Optional restatement of the brand the session is signed in to; the token decides' })
@UseGuards(BrandWorkspaceGuard)
@Controller('v1/brand/campaigns')
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @ZodApi({ summary: 'KPIs, daily series, funnel and leaderboard for one campaign', response: reportSchema })
  @Get(':id/report')
  @BrandRoles(...MARKETING_AND_FINANCE_ROLES)
  campaign(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.reports.campaign(req.brand, id);
  }
}
