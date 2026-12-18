import { Body, Controller, Get, Param, Patch, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodPipe } from '../../common/zod.js';
import { resolveRates } from '../campaigns/rates.js';
import { CountriesService } from '../countries/countries.service.js';
import { AdminOpsService } from './admin-ops.service.js';
import { IntegrationsService } from './integrations.service.js';
import { matrixSchema, taxonomySchema } from './settings-shapes.js';
import { SettingsService } from './settings.service.js';

const countryPatch = z.object({
  campaignsEnabled: z.boolean().optional(),
  nameAr: z.string().min(1).optional(),
  nameEn: z.string().min(1).optional(),
  currency: z.string().length(3).optional(),
  taxRateBp: z.number().int().min(0).max(10000).nullable().optional(),
  vatEnabled: z.boolean().optional(),
  feeRateBp: z.number().int().min(0).max(10000).nullable().optional(),
  giftFeeAmount: z.number().int().min(0).nullable().optional(),
});

const countryRow = z.object({
  code: z.string().length(2),
  nameAr: z.string(),
  nameEn: z.string(),
  currency: z.string().length(3),
  campaignsEnabled: z.boolean(),
  taxRateBp: z.number().int().nullable(),
  vatEnabled: z.boolean(),
  feeRateBp: z.number().int().nullable(),
  effectiveFeeRateBp: z.number().int().nullable(),
  feeRateSource: z.enum(['country', 'global', 'unset']),
  feeRateWarning: z.string().nullable(),
  giftFeeAmount: z.number().int().nullable(),
});

const settingsSchema = z.object({
  unreadable: z.array(z.object({ key: z.string(), message: z.string() })).optional(),
  matrix: z.unknown(),
  taxonomies: z.unknown(),
  tiers: z.unknown(),
  features: z.unknown(),
  discovery: z.unknown(),
  billing: z.unknown(),
  invitations: z.unknown(),
  wallet: z.unknown(),
  auth: z.unknown(),
  uploads: z.unknown(),
  storage: z.unknown(),
  lists: z.unknown(),
  influencers: z.unknown(),
  team: z.unknown(),
  chat: z.unknown(),
  urls: z.unknown(),
  visits: z.unknown(),
  notifications: z.unknown(),
  otp: z.unknown(),
  followerBands: z.unknown(),
  industries: z.unknown(),
});

@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('PLATFORM_ADMIN')
@Controller('v1/admin')
export class AdminSettingsController {
  constructor(
    private readonly settings: SettingsService,
    private readonly countries: CountriesService,
    private readonly integrations: IntegrationsService,
    private readonly ops: AdminOpsService,
  ) {}

  @ZodApi({
    summary: 'Country and platform matrix',
    response: z.object({ countries: z.array(z.object({ code: z.string().length(2), platforms: z.array(z.string()) })) }),
  })
  @Get('matrix')
  matrix() {
    return this.settings.get('matrix');
  }

  @ZodApi({
    summary: 'Replace the country and platform matrix',
    body: matrixSchema,
    response: z.object({ countries: z.array(z.object({ code: z.string().length(2), platforms: z.array(z.string()) })) }),
  })
  @Put('matrix')
  setMatrix(@Body(new ZodPipe(matrixSchema)) body: z.infer<typeof matrixSchema>) {
    return this.settings.set('matrix', body);
  }

  @ZodApi({
    summary: 'Enabled taxonomy codes',
    response: z.object({
      categories: z.array(z.string()),
      contentProfiles: z.array(z.string()),
      platforms: z.array(z.string()),
      genders: z.array(z.string()),
    }),
  })
  @Get('taxonomies')
  taxonomies() {
    return this.settings.get('taxonomies');
  }

  @ZodApi({
    summary: 'Replace the enabled taxonomy codes',
    body: taxonomySchema,
    response: z.object({
      categories: z.array(z.string()),
      contentProfiles: z.array(z.string()),
      platforms: z.array(z.string()),
      genders: z.array(z.string()),
    }),
  })
  @Put('taxonomies')
  setTaxonomies(@Body(new ZodPipe(taxonomySchema)) body: z.infer<typeof taxonomySchema>) {
    return this.settings.set('taxonomies', body);
  }

  @ZodApi({ summary: 'Every platform setting', response: settingsSchema })
  @Get('settings')
  all() {
    return this.settings.all();
  }

  @ZodApi({ summary: 'Replace one platform setting', body: z.record(z.string(), z.unknown()), response: settingsSchema })
  @Put('settings/:key')
  set(@Param('key') key: string, @Body() body: unknown) {
    return this.settings.set(key, body);
  }

  @ZodApi({
    summary: 'The industry vocabulary the organization filter offers, code and Arabic label',
    response: { schema: z.object({ code: z.string(), labelAr: z.string() }), isArray: true },
  })
  @Get('industries')
  industries() {
    return this.settings.get('industries');
  }

  @ZodApi({
    summary: 'Which integrations this deployment has credentials for, and nothing about the credentials',
    response: z.object({ items: z.array(z.object({ platform: z.string(), configured: z.boolean() })) }),
  })
  @Get('integrations')
  integrationsList() {
    return { items: this.integrations.list() };
  }

  @ZodApi({ summary: 'Every country with its campaign toggle and the fee that actually applies', response: { schema: countryRow, isArray: true } })
  @Get('countries')
  async countriesList() {
    const [rows, billing] = await Promise.all([this.countries.listAll(), this.settings.get('billing')]);
    return rows.map((row) => {
      const rates = resolveRates(
        { countryCode: row.code, feeRateBp: row.feeRateBp, taxRateBp: row.taxRateBp, vatEnabled: row.vatEnabled, giftFeeAmount: row.giftFeeAmount },
        billing.feeRateBp,
      );
      return {
        ...row,
        effectiveFeeRateBp: rates.feeRateBp,
        feeRateSource: rates.feeRateSource,
        feeRateWarning:
          rates.feeRateSource === 'unset'
            ? 'مفيش نسبة لهذا البلد ومفيش نسبة عامة، فالمبلغ الإجمالي غير معروف ولن يتم تحصيل أي رسم. اضبط النسبة العامة أو نسبة البلد قبل أي حملة هنا.'
            : null,
      };
    });
  }

  @ZodApi({ summary: 'Toggle campaigns, rename a country, set its tax rate, VAT switch and platform fee', body: countryPatch, response: countryRow })
  @Patch('countries/:code')
  updateCountry(@Param('code') code: string, @Body(new ZodPipe(countryPatch)) body: z.infer<typeof countryPatch>) {
    return this.ops.updateCountry(code, body);
  }
}
