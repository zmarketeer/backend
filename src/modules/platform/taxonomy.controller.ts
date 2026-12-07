import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { Public } from '../auth/jwt-auth.guard.js';
import { TAXONOMIES } from '../../common/taxonomy.js';

const taxonomyEntry = z.object({ code: z.string(), labelAr: z.string() });
export const taxonomyResponse = z.object({
  categories: z.array(taxonomyEntry),
  contentProfiles: z.array(taxonomyEntry),
});

/** One list for every app: codes with their Arabic labels, so no screen has to carry its own copy. */
@ApiTags('public')
@Controller('v1/public')
export class TaxonomyController {
  @ZodApi({ summary: 'Category and content-profile codes with their Arabic labels', response: taxonomyResponse })
  @Public() @Get('taxonomy')
  list() {
    return TAXONOMIES;
  }
}
