import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { TaxonomyUsageService } from './taxonomy-usage.service.js';

const usageRow = z.object({
  code: z.string(),
  /** How many influencer profiles carry this code. Zero is a real reading: nobody uses it. */
  profiles: z.number().int(),
  /** False for a code the data carries and the taxonomy does not: in use, not listed. */
  inTaxonomy: z.boolean(),
});

export const taxonomyUsageResponse = z.object({
  categories: z.array(usageRow),
  contentProfiles: z.array(usageRow),
});

/**
 * The taxonomy table's usage column, answered once.
 *
 * One request for every code rather than one per code: the console draws a count beside each row, and a count the
 * browser assembles from N requests is a number that renders as zero when one of them fails.
 */
@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('PLATFORM_ADMIN')
@Controller('v1/admin/taxonomies')
export class AdminTaxonomiesController {
  constructor(private readonly usage: TaxonomyUsageService) {}

  @ZodApi({
    summary: 'How many profiles carry each category and content-profile code, in one answer',
    response: taxonomyUsageResponse,
  })
  @Get('usage')
  counts() {
    return this.usage.usage();
  }
}
