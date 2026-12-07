import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/jwt-auth.guard.js';
import { TAXONOMIES } from '../../common/taxonomy.js';

/** One list for every app: codes with their Arabic labels, so no screen has to carry its own copy. */
@ApiTags('public')
@Controller('v1/public')
export class TaxonomyController {
  @Public() @Get('taxonomy')
  list() {
    return TAXONOMIES;
  }
}
