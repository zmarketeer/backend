import { BadRequestException, Body, Controller, Get, Inject, Param, Patch, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodPipe } from '../../common/zod.js';
import { DB, schema, type Db } from '../../db/db.js';
import { CountriesService } from '../countries/countries.service.js';
import { SettingsService } from './settings.service.js';

const countryPatch = z.object({
  campaignsEnabled: z.boolean().optional(),
  nameAr: z.string().min(1).optional(),
  nameEn: z.string().min(1).optional(),
  currency: z.string().length(3).optional(),
});

@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('PLATFORM_ADMIN')
@Controller('v1/admin')
export class AdminController {
  constructor(
    private readonly settings: SettingsService,
    private readonly countries: CountriesService,
    @Inject(DB) private readonly db: Db,
  ) {}

  @Get('settings')
  all() {
    return this.settings.all();
  }

  @Put('settings/:key')
  set(@Param('key') key: string, @Body() body: unknown) {
    return this.settings.set(key, body);
  }

  @Get('countries')
  countriesList() {
    return this.countries.listAll();
  }

  @Patch('countries/:code')
  async updateCountry(@Param('code') code: string, @Body(new ZodPipe(countryPatch)) body: z.infer<typeof countryPatch>) {
    if (Object.keys(body).length === 0) throw new BadRequestException('Nothing to update');
    const [row] = await this.db
      .update(schema.countries)
      .set(body)
      .where(eq(schema.countries.code, code.toUpperCase()))
      .returning();
    if (!row) throw new BadRequestException('Unknown country');
    return row;
  }
}
