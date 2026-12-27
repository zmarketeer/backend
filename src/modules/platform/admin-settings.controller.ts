import { Body, ConflictException, Controller, Get, HttpCode, Param, Patch, Post, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodPipe } from '../../common/zod.js';
import { resolveRates } from '../campaigns/rates.js';
import { countryLaunchState, countryScrapingPriority } from '../../db/schema/enums.js';
import { CountriesService, SCRAPING_PRIORITY_HOURS } from '../countries/countries.service.js';
import { AdminOpsService } from './admin-ops.service.js';
import { IntegrationsService } from './integrations.service.js';
import { PLATFORMS, matrixSchema, taxonomySchema } from './settings-shapes.js';
import { SettingsService } from './settings.service.js';

/**
 * A real IANA zone, checked against the platform's own list rather than a copy of the console's seven.
 *
 * The frame offers seven zones because those are the markets it was drawn for. A route limited to them would
 * refuse the eighth market without anyone deciding that, so this asks the runtime whether the name is a zone it
 * knows - the same answer every scheduler on the box would give.
 */
const ianaTimeZone = z
  .string()
  .min(1)
  .refine((zone) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: zone });
      return true;
    } catch {
      return false;
    }
  }, 'Not an IANA timezone name');

const countryPatch = z.object({
  campaignsEnabled: z.boolean().optional(),
  nameAr: z.string().min(1).optional(),
  nameEn: z.string().min(1).optional(),
  currency: z.string().length(3).optional(),
  taxRateBp: z.number().int().min(0).max(10000).nullable().optional(),
  vatEnabled: z.boolean().optional(),
  feeRateBp: z.number().int().min(0).max(10000).nullable().optional(),
  giftFeeAmount: z.number().int().min(0).nullable().optional(),
  /** The dialling prefix as a person writes it, plus sign included. Null clears it. */
  dialCode: z
    .string()
    .regex(/^\+[0-9]{1,4}$/, 'A dial code is a plus and up to four digits, e.g. +968')
    .nullable()
    .optional(),
  /** The zone a campaign scheduled here starts from. Null clears it; it is never filled in from the server. */
  timezone: ianaTimeZone.nullable().optional(),
  /** HIGH is every six hours, MEDIUM daily, LOW weekly - the cadence the screen prints beside each choice. */
  scrapingPriority: z.enum(countryScrapingPriority.enumValues).optional(),
  /** ACTIVE, PILOT or DRAFT. Written together with `campaignsEnabled`, which is derived from it. */
  launchState: z.enum(countryLaunchState.enumValues).optional(),
  /** What a person needs to know before running a campaign here. Null clears it. */
  operationalNotes: z.string().max(4000).nullable().optional(),
});

/**
 * A country as the console creates it: the patch body plus the code.
 *
 * The code is the row's identity - the matrix keys on it and every link the console draws carries it - so it
 * is accepted once, here, and the patch route has no way to change it. Uppercase is enforced rather than
 * upper-cased for the caller: a console that writes `eg` and reads `EG` has two keys for one country.
 */
const countryCreate = countryPatch.extend({
  code: z
    .string()
    .regex(/^[A-Z]{2}$/, 'A country code is two uppercase letters, ISO 3166-1 alpha-2')
    .describe('ISO 3166-1 alpha-2, uppercase. Immutable after creation.'),
  nameAr: z.string().min(1),
  nameEn: z.string().min(1),
  currency: z.string().length(3).describe('Must be a currency the platform already prices in'),
  /**
   * The platforms this country runs on, written into the matrix in the same call.
   *
   * The screen creates the country and its platform set in one action. Omitted means what the route did before:
   * the country exists and the operator sets its platforms from the matrix afterwards.
   */
  platforms: z.array(z.enum(PLATFORMS)).optional(),
});

const countryRow = z.object({
  code: z.string().length(2),
  nameAr: z.string(),
  nameEn: z.string(),
  currency: z.string().length(3),
  campaignsEnabled: z.boolean(),
  dialCode: z.string().nullable(),
  timezone: z.string().nullable(),
  scrapingPriority: z.enum(countryScrapingPriority.enumValues),
  /** The cadence that priority means, in hours, so no screen keeps its own copy of the mapping. */
  scrapingIntervalHours: z.number().int(),
  launchState: z.enum(countryLaunchState.enumValues),
  operationalNotes: z.string().nullable(),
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
  // The floor and the staleness window for self-serve top-ups. Named here because the console reads this
  // response as the list of settings there are: a key the service returns but the document omits is a screen
  // nobody builds.
  walletTopup: z.unknown(),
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

  /**
   * What a set of proposed bands would move, before anyone saves it.
   *
   * A sibling of the settings PUT rather than a `dryRun` flag on it: a flag on a write route is one typo away from
   * a write, and this route can only ever read. It takes the same shape the `followerBands` setting stores and
   * answers the same `{platform, threshold, profiles}` list the settings read carries.
   */
  @ZodApi({
    summary: 'How many profiles a proposed set of follower bands would move, without saving it',
    body: z.record(z.string(), z.array(z.object({ name: z.string().min(1), labelAr: z.string().min(1), minFollowers: z.number().int().min(0), maxFollowers: z.number().int().min(1).nullable(), sortOrder: z.number().int().min(0) }))),
    response: z.object({
      followerBandBoundaryMoves: z.array(z.object({ platform: z.string(), threshold: z.number().int(), profiles: z.number().int() })),
    }),
  })
  @Post('settings/followerBands/preview')
  @HttpCode(200)
  previewFollowerBands(@Body() body: unknown) {
    return this.settings.previewFollowerBands(body);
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

  /**
   * One country row as the console reads it, with the fee that actually applies.
   *
   * The list and the create route answer through this, so a country the console has just created carries the
   * same `effectiveFeeRateBp` and `feeRateSource` the list will show it under a second later - the matrix
   * cannot name a rate for one row and not for the next.
   */
  private async withRates<
    T extends {
      code: string;
      feeRateBp: number | null;
      taxRateBp: number | null;
      vatEnabled: boolean;
      giftFeeAmount: number | null;
      scrapingPriority: 'HIGH' | 'MEDIUM' | 'LOW';
    },
  >(rows: T[]) {
    const billing = await this.settings.get('billing');
    return rows.map((row) => {
      const rates = resolveRates(
        { countryCode: row.code, feeRateBp: row.feeRateBp, taxRateBp: row.taxRateBp, vatEnabled: row.vatEnabled, giftFeeAmount: row.giftFeeAmount },
        billing.feeRateBp,
      );
      return {
        ...row,
        scrapingIntervalHours: SCRAPING_PRIORITY_HOURS[row.scrapingPriority],
        effectiveFeeRateBp: rates.feeRateBp,
        feeRateSource: rates.feeRateSource,
        feeRateWarning:
          rates.feeRateSource === 'unset'
            ? 'مفيش نسبة لهذا البلد ومفيش نسبة عامة، فالمبلغ الإجمالي غير معروف ولن يتم تحصيل أي رسم. اضبط النسبة العامة أو نسبة البلد قبل أي حملة هنا.'
            : null,
      };
    });
  }

  @ZodApi({ summary: 'Every country with its campaign toggle and the fee that actually applies', response: { schema: countryRow, isArray: true } })
  @Get('countries')
  async countriesList() {
    return this.withRates(await this.countries.listAll());
  }

  @ZodApi({ summary: 'Add a country: the patch body plus its code, which cannot change afterwards', body: countryCreate, response: countryRow })
  @Post('countries')
  async createCountry(@Body(new ZodPipe(countryCreate)) body: z.infer<typeof countryCreate>) {
    const priced = await this.countries.currencies();
    // A currency nobody prices in would create a country whose money has no rate, no wallet and no ledger.
    if (!priced.includes(body.currency.toUpperCase())) {
      throw new ConflictException({
        code: 'CURRENCY_NOT_PRICED',
        message: `The platform prices in ${priced.join(', ')}; ${body.currency} is not one of them`,
        currencies: priced,
      });
    }
    const { platforms, ...country } = body;
    const row = await this.ops.createCountry({ ...country, currency: body.currency.toUpperCase() });
    // The country and its platform set in one action, because the screen asks for both at once. The matrix is
    // the one place platforms per country live; a second table would be a second answer to the same question.
    if (platforms) {
      const matrix = await this.settings.get('matrix');
      const others = matrix.countries.filter((c) => c.code.toUpperCase() !== row.code);
      await this.settings.set('matrix', { countries: [...others, { code: row.code, platforms }] });
    }
    const [decorated] = await this.withRates([row]);
    return decorated;
  }

  @ZodApi({ summary: 'Toggle campaigns, rename a country, set its tax rate, VAT switch and platform fee', body: countryPatch, response: countryRow })
  @Patch('countries/:code')
  updateCountry(@Param('code') code: string, @Body(new ZodPipe(countryPatch)) body: z.infer<typeof countryPatch>) {
    return this.ops.updateCountry(code, body);
  }
}
