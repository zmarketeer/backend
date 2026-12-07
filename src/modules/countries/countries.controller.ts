import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { Public } from '../auth/jwt-auth.guard.js';
import { CountriesService } from './countries.service.js';

/** The country row as the public list returns it. */
const countrySchema = z.object({
  code: z.string().length(2),
  nameAr: z.string(),
  nameEn: z.string(),
  currency: z.string().length(3),
  campaignsEnabled: z.boolean(),
});

@ApiTags('public')
@Controller('v1/public')
export class CountriesController {
  constructor(private readonly countries: CountriesService) {}

  @ZodApi({ summary: 'Countries where campaigns can run', response: { schema: countrySchema, isArray: true } })
  @Public() @Get('countries')
  list() {
    return this.countries.listEnabled();
  }

  @ZodApi({ summary: 'Currencies derived from the enabled countries', response: z.object({ currencies: z.array(z.string().length(3)) }) })
  @Public() @Get('currencies')
  async currencies() {
    return { currencies: await this.countries.currencies() };
  }
}
