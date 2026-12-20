import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { Public } from '../auth/jwt-auth.guard.js';
import { TAXONOMIES } from '../../common/taxonomy.js';
import { CategoriesService } from './categories.service.js';

// `labelAr` is kept as the field name every screen already reads; `labelEn` and `parentCode` are added beside it,
// so this is an additive change to a payload three apps already consume.
const taxonomyEntry = z.object({ code: z.string(), labelAr: z.string() });
const categoryEntry = taxonomyEntry.extend({ labelEn: z.string(), parentCode: z.string().nullable() });
export const taxonomyResponse = z.object({
  categories: z.array(categoryEntry),
  contentProfiles: z.array(taxonomyEntry),
});

/** One list for every app: codes with their Arabic labels, so no screen has to carry its own copy. */
@ApiTags('public')
@Controller('v1/public')
export class TaxonomyController {
  constructor(private readonly categories: CategoriesService) {}

  @ZodApi({
    summary: 'Category and content-profile codes with their Arabic and English titles',
    response: taxonomyResponse,
  })
  @Public() @Get('taxonomy')
  async list() {
    // Categories come from the table so a title can be corrected without a deploy; content profiles are still a
    // constant and are served as one.
    const rows = await this.categories.list();
    return {
      categories: rows.map((row) => ({ code: row.code, labelAr: row.titleAr, labelEn: row.titleEn, parentCode: row.parentCode })),
      contentProfiles: TAXONOMIES.contentProfiles,
    };
  }
}
