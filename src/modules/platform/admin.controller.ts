import { BadRequestException, Body, Controller, Get, Inject, Param, ParseUUIDPipe, Patch, Put, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodPipe } from '../../common/zod.js';
import { DB, schema, type Db } from '../../db/db.js';
import { CountriesService } from '../countries/countries.service.js';
import {
  AdminService,
  coverageReviewSchema,
  influencerPatchSchema,
  matrixSchema,
  pageQuerySchema,
  taxonomySchema,
} from './admin.service.js';
import { SettingsService } from './settings.service.js';

const countryPatch = z.object({
  campaignsEnabled: z.boolean().optional(),
  nameAr: z.string().min(1).optional(),
  nameEn: z.string().min(1).optional(),
  currency: z.string().length(3).optional(),
});

const listQuery = pageQuerySchema.extend({
  q: z.string().max(120).optional(),
  licenseStatus: z.string().optional(),
  isVerified: z.enum(['true', 'false']).optional(),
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
    private readonly admin: AdminService,
    @Inject(DB) private readonly db: Db,
  ) {}

  @Get('stats')
  stats() {
    return this.admin.stats();
  }

  @Get('organizations')
  organizations() {
    return this.admin.organizations();
  }

  @Get('brands')
  brands() {
    return this.admin.brands();
  }

  @Get('branches')
  branches() {
    return this.admin.branches();
  }

  @Get('influencers')
  influencers(@Query(new ZodPipe(listQuery)) query: z.infer<typeof listQuery>) {
    return this.admin.influencers(query);
  }

  @Patch('influencers/:id')
  updateInfluencer(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(influencerPatchSchema)) body: z.infer<typeof influencerPatchSchema>) {
    return this.admin.updateInfluencer(id, body);
  }

  @Get('campaigns')
  campaigns(@Query('status') status?: string) {
    return this.admin.campaigns(status);
  }

  @Get('coverages')
  coverages(@Query('status') status?: string, @Query('platform') platform?: string) {
    return this.admin.coverages(status, platform);
  }

  @Patch('coverages/:id')
  reviewCoverage(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(coverageReviewSchema)) body: z.infer<typeof coverageReviewSchema>,
  ) {
    return this.admin.reviewCoverage(id, body, req.user.id);
  }

  @Get('matrix')
  matrix() {
    return this.settings.get('matrix');
  }

  @Put('matrix')
  setMatrix(@Body(new ZodPipe(matrixSchema)) body: z.infer<typeof matrixSchema>) {
    return this.settings.set('matrix', body);
  }

  @Get('taxonomies')
  taxonomies() {
    return this.settings.get('taxonomies');
  }

  @Put('taxonomies')
  setTaxonomies(@Body(new ZodPipe(taxonomySchema)) body: z.infer<typeof taxonomySchema>) {
    return this.settings.set('taxonomies', body);
  }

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
