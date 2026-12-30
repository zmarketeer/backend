import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query, Req, UploadedFile, UseGuards, UseInterceptors, Put } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { isRealDay } from '../../common/calendar-day.js';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { BrandRoles, BrandWorkspaceGuard, MARKETING_ROLES } from '../brands/brand-workspace.guard.js';
import { PLATFORMS, filterCatalog } from './filters.js';
import { GENDERS } from '../platform/settings-shapes.js';
import { InfluencersService, facetsSchema, searchSchema } from './influencers.service.js';
import { UPLOAD_BODY_CEILING_BYTES } from '../storage/storage.service.js';

const ratingSchema = z.object({
  campaignId: z.string().uuid(),
  score: z.number().int().min(1).max(5),
  comment: z.string().max(2000).optional(),
});

const filterGroupSchema = z.object({
  group: z.string(),
  fields: z.array(
    z.object({
      field: z.string(),
      kind: z.string(),
      label: z.string(),
      values: z.array(z.string()).optional(),
      ops: z.array(z.string()),
    }),
  ),
});

/** One row of the discovery list: what a brand sees before opening a profile. */
export const influencerCardSchema = z.object({
  id: z.string().uuid(),
  displayName: z.string(),
  countryCode: z.string().length(2),
  city: z.string().nullable(),
  gender: z.string().nullable(),
  categories: z.array(z.string()),
  contentProfile: z.array(z.string()),
  isVerified: z.boolean(),
  tier: z.string().nullable(),
  licenseStatus: z.string(),
  ratePerCampaignNet: z.number().int().nullable(),
  rateCurrency: z.string().length(3),
  followers: z.number().int(),
  engagementRate: z.number(),
  // The handle under the name, from the highest-ranked verified account - the same account the avatar comes
  // from. Null when she has no verified account, and never a PENDING one: a typed handle nobody checked is
  // not a fact about her yet.
  handle: z.string().nullable(),
  /**
   * Which platform her numbers come from, and that platform's follower count - both sent by the discovery read and
   * neither declared, so a generated client could not draw the badge the card already shows.
   */
  largestPlatform: z.string().nullable(),
  platformFollowers: z.number().int().nullable(),
  // The largest average views across the profile's channels over the last 30 days, or null when no
  // channel has ever been read.
  views: z.number().int().nullable(),
  /**
   * Where that 30-day figure came from: DEMO, MEASURED, or null when no channel has a reading in the window. The card
   * prints one short line rather than letting a seeded figure read as a measurement.
   */
  viewsSource: z.enum(['DEMO', 'MEASURED', 'MIXED']).nullable(),
  // The first linked account's avatar in the product's platform order, or null when none has one.
  avatarUrl: z.string().nullable(),
  // The two largest verified channels with their follower counts, largest first - what the card's
  // «المنصات» block draws. Empty when she has no verified channel.
  accounts: z.array(z.object({ platform: z.string(), followers: z.number().int() })),
  // The size band the card prints («ماكرو», «ميكرو»). Null when she falls outside every configured band
  // or has no channels at all - the card draws no chip rather than guessing the nearest band.
  followerBand: z
    .object({ name: z.string(), labelAr: z.string(), minFollowers: z.number().int(), maxFollowers: z.number().int().nullable() })
    .nullable(),
});

const accountSchema = z.object({
  id: z.string().uuid(),
  influencerId: z.string().uuid(),
  platform: z.string(),
  handle: z.string(),
  followers: z.number().int(),
  engagementRate: z.number(),
  avatarUrl: z.string().nullable(),
  createdAt: z.coerce.date(),
});

const chartSchema = z.object({
  accountId: z.string().uuid(),
  platform: z.string(),
  handle: z.string(),
  /**
   * What the platform says about the account itself, nulls intact (WORK.md items 33-34).
   *
   * Every field is nullable and null means nobody has read it - never zero, and never "not verified". The console
   * answers «مش متقرأ لسه» for a null number and says nothing at all about a null badge.
   */
  facts: z.object({
    following: z.number().int().nullable(),
    postsCount: z.number().int().nullable(),
    bio: z.string().nullable(),
    isVerified: z.boolean().nullable(),
    isVisible: z.boolean().nullable(),
    averageViews: z.number().int().nullable(),
    readAt: z.coerce.date().nullable(),
  }),
  /** Where the points come from: DEMO, MEASURED, MIXED, or null when the window holds no rows. */
  seriesSource: z.enum(['DEMO', 'MEASURED', 'MIXED']).nullable(),

  /** VERIFIED, NOT_VERIFIED, or NOT_READ. A badge nobody asked about is not a badge that came back negative. */
  verification: z.string(),
  series: z.array(
    z.object({
      day: z.string(),
      followers: z.number().int(),
      // Nullable, because the columns are: a day with no reading is "no data", never a zero the
      // chart would draw as a real measurement.
      avgViews: z.number().int().nullable(),
      avgLikes: z.number().int().nullable(),
      avgComments: z.number().int().nullable(),
      /** Each point carries its own provenance: a window can mix a measured day with a seeded one. */
      source: z.enum(['DEMO', 'MEASURED']).nullable(),
    }),
  ),
  forecast: z.array(z.object({ day: z.string(), followers: z.number().int() })),
});

/**
 * The detail is the card minus the six aggregates the card computes for a list and the detail does not: it sends the
 * accounts and the series, and a reader derives the rest from those. Declaring them here made the document promise
 * six values the route never returns - the #657 direction - so they are omitted rather than invented at the handler.
 */
export const influencerDetailSchema = influencerCardSchema
  .omit({ followers: true, engagementRate: true, views: true, viewsSource: true, largestPlatform: true, platformFollowers: true })
  .extend({
  userId: z.string().uuid().nullable(),
  bio: z.string().nullable(),
  birthYear: z.number().int().nullable(),
  /**
   * The five profile fields frame `_12` draws that the document did not declare (#529).
   *
   * They are on the row and were already in the payload - the read spreads the influencer - so what was missing
   * was the declaration: without it a generated client has no type for them, and the portal's profile screen
   * cannot draw a field it cannot read. Declaring them is the fix, and it is worth saying plainly rather than
   * adding a second query that returns the same values.
   *
   * Every one is null or empty on rows that never collected it, and the screen says «غير مسجل» in words rather
   * than drawing a dash: a dash over a field nobody filled reads as a person who left it blank.
   *
   * `socialSinceYear` is a year, not a date: that is the precision the column stores, and declaring it as a date
   * would invite a screen to print a day nobody recorded. `languages` is a list of names - the frame draws fluency
   * beside each one, and fluency is not collected, so it is not claimed here.
   */
  birthDate: z.string().nullable(),
  joinedAt: z.string().datetime(),
  socialSinceYear: z.number().int().nullable(),
  nationalities: z.array(z.string()),
  languages: z.array(z.string()),
  /**
   * Two more the frame `_12` draws, and the same gap as the five above: on the row, in the payload, undeclared.
   *
   * A brand's profile screen cannot draw a field the document does not name, so the portal was listing them as
   * fields the platform does not collect - which was the opposite of the truth, since she can answer both.
   * `childrenCount` is null for "not answered" and 0 for "she has none", and those are different sentences on the
   * screen, so the null is declared rather than collapsed to a number.
   *
   * `religion` is deliberately absent: see the omission in the service. It is hers to answer and never a brand's
   * to read, so it is not declared and it does not travel.
   */
  maritalStatus: z.string().nullable(),
  childrenCount: z.number().int().nullable(),
  /**
   * The rest of what the read sends and the document did not name - found by comparing the two rather than by
   * reading the schema, which is the only way this class of gap gets found at all.
   *
   * Every one here is a fact about her work that a brand's screen can legitimately draw: her credibility score, her
   * profession, whether she holds a licence and what it covers, whether she prices by rate or by campaign, the
   * voucher floor she will take, and the collaboration types she offers. `rates` is what an invitation to her would
   * offer and the read has always returned it.
   *
   * The fields that are *not* here were removed from the payload instead of declared: see the withheld list in the
   * service, which names each one and why.
   */
  credibilityScore: z.number().int().nullable().describe('Retired: never computed, always null - kept in the response only because old audit snapshots name it, not because a score is pending.'),
  profession: z.string().nullable(),
  hasLicense: z.boolean(),
  licenseCategory: z.string().nullable(),
  licenseIssuer: z.string().nullable(),
  licenseExpiresOn: z.string().nullable(),
  hasRate: z.boolean(),
  minVoucherValue: z.number().int().nullable(),
  collaborationTypes: z.array(z.string()),
  rates: z.array(z.object({ type: z.string(), currency: z.string(), amountNet: z.number().int() })),
  isVisible: z.boolean(),
  licenseNumber: z.string().nullable(),
  /**
   * Her linked accounts, in the shape the read sends: the account object carries its own status, formats,
   * credibility score, following and post count, and the card draws several of them. Declared here rather than
   * trimmed, because none of them is private and the portal already reads the raw payload.
   */
  accounts: z.array(
    accountSchema.extend({
      status: z.string(),
      formats: z.array(z.string()),
      credibilityScore: z.number().int().nullable().describe('Retired: never computed, always null - kept in the response only because old audit snapshots name it, not because a score is pending.'),
      following: z.number().int().nullable(),
      postsCount: z.number().int().nullable(),
      accountBio: z.string().nullable(),
      isVerified: z.boolean(),
      isVisible: z.boolean(),
      averageViews: z.number().int().nullable(),
      factsReadAt: z.coerce.date().nullable(),
    }),
  ),
  charts: z.array(chartSchema),
  lookalikes: z.array(
    z.object({
      id: z.string().uuid(),
      displayName: z.string(),
      categories: z.array(z.string()),
    }),
  ),
  workedWithBrandCampaigns: z.number().int(),
  // An unrated influencer has no rows: the average is null and the count says so.
  advertiserRating: z.object({ average: z.number().nullable(), count: z.number().int() }),
  // Null when the profile sits outside every configured band, or has no channels at all.
  followerBand: z
    .object({ name: z.string(), labelAr: z.string(), minFollowers: z.number().int(), maxFollowers: z.number().int().nullable() })
    .nullable(),
  });

/**
 * The same profile, for the platform admin's read rather than a brand's.
 *
 * It carries what the advertiser path withholds - the platform's own review of the account, her address, her
 * religion, the terms she accepted, and the storage keys - because the admin's job includes all of them and the
 * service returns them when `ctx` is null. Declaring them is what keeps the published document equal to what that
 * route actually sends; the withholding is a property of the audience, not of the row.
 */
export const adminInfluencerDetailSchema = influencerDetailSchema.extend({
  approvalStatus: z.string(),
  reviewedAt: z.coerce.date().nullable(),
  rejectionReason: z.string().nullable(),
  religion: z.string().nullable(),
  address: z.string().nullable(),
  photoKey: z.string().nullable(),
  licenseDocumentKey: z.string().nullable(),
  termsAcceptedAt: z.coerce.date().nullable(),
  termsReceivedAt: z.coerce.date().nullable(),
  termsVersion: z.string().nullable(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

@ApiTags('brand')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Brand-Id', required: false, description: 'Optional restatement of the brand the session is signed in to; the token decides' })
@UseGuards(BrandWorkspaceGuard)
@Controller('v1/brand/influencers')
export class BrandInfluencersController {
  constructor(private readonly influencers: InfluencersService) {}

  @ZodApi({ summary: 'The filter catalog discovery is built from', response: { schema: filterGroupSchema, isArray: true } })
  @Get('filters')
  @BrandRoles(...MARKETING_ROLES)
  filters() {
    return filterCatalog();
  }

  @ZodApi({
    summary: 'The cities the discovery filter can offer, from profiles a brand can see',
    query: z.object({ country: z.string().length(2).optional() }),
    response: z.object({
      items: z.array(z.object({ countryCode: z.string().length(2), city: z.string() })),
    }),
  })
  @Get('cities')
  @BrandRoles(...MARKETING_ROLES)
  cities(@Query(new ZodPipe(z.object({ country: z.string().length(2).optional() }))) query: { country?: string }) {
    return this.influencers.cities(query.country);
  }

  @ZodApi({
    summary: 'Search influencers with a filter AST',
    body: searchSchema,
    response: z.object({
      items: z.array(influencerCardSchema),
      page: z.number().int(),
      pageSize: z.number().int(),
      total: z.number().int(),
    }),
  })
  @Post('search')
  @BrandRoles(...MARKETING_ROLES)
  search(@Req() req: any, @Body(new ZodPipe(searchSchema)) body: any) {
    return this.influencers.search(req.brand, body);
  }

  @ZodApi({
    summary: 'Per-platform counts for the discovery rail, as facet counts under the same filter',
    body: facetsSchema,
    response: z.object({
      total: z.number().int(),
      // True when the platform filter could not be lifted out of the filter (it sits under an `or` or a
      // `not`), so the counts describe the filtered set rather than what each platform would offer.
      platformFilterApplied: z.boolean(),
      platforms: z.array(z.object({ platform: z.enum(PLATFORMS), count: z.number().int() })),
      /**
       * The follower bands as the chips draw them: the same four fields a card carries per influencer, read from the
       * same setting, smallest floor first. One set, because every platform inherits the default list today.
       */
      followerBands: z.array(
        z.object({ name: z.string(), labelAr: z.string(), minFollowers: z.number(), maxFollowers: z.number().nullable() }),
      ),
    }),
  })
  @Post('facets')
  @BrandRoles(...MARKETING_ROLES)
  facets(@Req() req: any, @Body(new ZodPipe(facetsSchema)) body: any) {
    return this.influencers.facets(req.brand, body);
  }

  @ZodApi({
    summary: 'One row per channel with its averages over a window',
    query: z.object({ days: z.coerce.number().int().min(1).max(365).optional() }),
    response: {
      schema: z.object({
        accountId: z.string().uuid(),
        platform: z.string(),
        handle: z.string(),
        followers: z.number().int(),
        engagementRate: z.number().nullable(),
        windowDays: z.number().int(),
        samples: z.number().int(),
        avgViews: z.number().int().nullable(),
        avgLikes: z.number().int().nullable(),
        avgComments: z.number().int().nullable(),
        /** What the window is made of: DEMO, MEASURED, MIXED, or null when it holds no rows at all. */
        seriesSource: z.enum(['DEMO', 'MEASURED', 'MIXED']).nullable(),
      }),
      isArray: true,
    },
  })
  @Get(':id/channels')
  @BrandRoles(...MARKETING_ROLES)
  channels(@Param('id', ParseUUIDPipe) id: string, @Query('days') days?: string) {
    return this.influencers.channels(id, parseWindow(days));
  }

  @ZodApi({
    summary: 'Rate an influencer for a campaign the brand invited them to',
    body: ratingSchema,
    response: z.object({
      id: z.string().uuid(),
      score: z.number().int(),
      comment: z.string().nullable(),
      rating: z.object({ average: z.number().nullable(), count: z.number().int() }),
    }),
  })
  @Post(':id/ratings')
  @BrandRoles(...MARKETING_ROLES)
  rate(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(ratingSchema)) body: z.infer<typeof ratingSchema>) {
    return this.influencers.rate(req.brand, id, body);
  }

  @ZodApi({ summary: 'Full profile: accounts, 15-day series, forecast and lookalikes', response: influencerDetailSchema })
  @Get(':id')
  @BrandRoles(...MARKETING_ROLES)
  detail(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.influencers.detail(req.brand, id);
  }
}

/** A window in days, refused outside the range the schemas document rather than silently clamped. */
function parseWindow(raw?: string): number {
  if (raw === undefined || raw === '') return 30;
  const days = Number(raw);
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new BadRequestException('days must be a whole number from 1 to 365');
  return days;
}

/** Her own profile edits. `gender` derives from the taxonomy the platform already owns, so a person
 * who is OTHER can save the value the taxonomy gave her instead of a hand-written pair refusing it. */
/** The marital states her screen offers. Stored as the code; the app draws the Arabic label. */
export const MARITAL_STATUSES = ['SINGLE', 'ENGAGED', 'MARRIED', 'DIVORCED', 'WIDOWED'] as const;

/**
 * A date she typed, as year-month-day.
 *
 * Three refusals, each in the words she will read: the shape, a day that does not exist (2026-02-30), and a
 * future date. The age floor is 13 because that is the age at which the platform lets somebody hold an
 * account, so a birth date younger than that is a typo, not a person.
 */
const birthDateInput = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'تاريخ الميلاد لازم يكون بالشكل سنة-شهر-يوم، مثال ١٩٩٦-٠٤-١٧.' })
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  }, { message: 'التاريخ ده مش موجود في التقويم. راجعيه تاني.' })
  // After the round-trip check, which already refuses 2026-02-30 and 0000-00-00 in the words her screen has always
  // used. This one catches what that check lets through: `0000-01-01` round-trips fine and Postgres has no year zero,
  // so the row was refused with a 500 for a date the schema had approved.
  .refine(isRealDay, { message: 'تاريخ الميلاد مش يوم حقيقي في التقويم.' })
  .refine((value) => new Date(`${value}T00:00:00Z`).getTime() <= Date.now(), {
    message: 'تاريخ الميلاد ما ينفعش يكون في المستقبل.',
  })
  .refine((value) => {
    const thirteenYearsAgo = new Date();
    thirteenYearsAgo.setUTCFullYear(thirteenYearsAgo.getUTCFullYear() - 13);
    return new Date(`${value}T00:00:00Z`).getTime() <= thirteenYearsAgo.getTime();
  }, { message: 'المنصة للأعمار من ١٣ سنة وطالع، فالتاريخ ده مش مظبوط.' });

/** A two-letter country code, upper-cased here so "eg" and "EG" are the same nationality. */
const countryCodeInput = z
  .string()
  .trim()
  .transform((value) => value.toUpperCase())
  .refine((value) => /^[A-Z]{2}$/.test(value), { message: 'الجنسية بتتكتب بكود الدولة بحرفين، زي EG أو SA.' });

export const profilePatch = z.object({
  displayName: z.string().min(1).optional(),
  city: z.string().optional(),
  bio: z.string().max(2000).optional(),
  categories: z.array(z.string().min(1)).max(10).optional(),
  contentProfile: z.array(z.string().min(1)).max(10).optional(),
  // Nullable as well as optional throughout: absent leaves what she chose, null clears it. An enum, a number and a
  // date have no empty-string spelling, so without the null they can be replaced but never unset.
  gender: z.enum(GENDERS).nullable().optional(),
  // Legacy: the year the older screens and the age filter read. Kept in step with the date below, never sent alone by
  // the current screen - but it is clearable on its own, because rows already exist that hold a year and no date.
  birthYear: z.number().int().min(1940).max(2010).nullable().optional(),
  isVisible: z.boolean().optional(),
  // The ten fields her profile screen asks for. Everything is optional: she saves as she fills, and a field
  // she has not reached yet is absent rather than an error.
  // Clearing the date clears the year with it, in the same write: a derived value must not outlive the thing it was
  // derived from, or the age filter keeps filtering her by a date she took back.
  birthDate: birthDateInput.nullable().optional(),
  address: z.string().trim().max(500, { message: 'العنوان طويل أوي، اختصريه شوية.' }).optional(),
  // Nullable as well as optional, and the two mean different things: absent leaves what she chose, null clears it.
  // A fixed list has no way to say "not answered" otherwise - an empty string is not one of its choices - so without
  // the null a woman who tapped the wrong status could change it but never take it back.
  maritalStatus: z.enum(MARITAL_STATUSES, { message: 'الحالة الاجتماعية لازم تكون واحدة من الاختيارات المتاحة.' }).nullable().optional(),
  religion: z.string().trim().max(60, { message: 'الديانة طويلة أوي، اكتبيها في كلمة أو اتنين.' }).optional(),
  // Null clears it, zero is an answer: she may have no children, and that is not the same as never having said.
  // The service stores both as they arrive, so the difference survives to every read.
  childrenCount: z
    .number()
    .int()
    .min(0, { message: 'عدد الأطفال ما ينفعش يكون أقل من صفر.' })
    .max(30, { message: 'العدد ده كبير أوي، راجعيه.' })
    .nullable()
    .optional(),
  nationalities: z.array(countryCodeInput).max(5, { message: 'خمس جنسيات كفاية، اختاري الأهم.' }).optional(),
  languages: z
    .array(z.string().trim().min(1).max(40))
    .max(10, { message: 'عشر لغات كفاية.' })
    .optional(),
  profession: z.string().trim().max(120, { message: 'المهنة طويلة أوي، اختصريها.' }).optional(),
  socialSinceYear: z
    .number()
    .int()
    .min(1990, { message: 'السنة دي قديمة أوي على السوشيال ميديا، راجعيها.' })
    .max(new Date().getUTCFullYear(), { message: 'السنة دي لسه ما جاتش.' })
    .nullable()
    .optional(),
  // التسعير والظهور: hers to set, because the professional information screen is where she decides whether she
  // prices at all, the floor she will not go under, and the kinds of work she takes. The validation is the
  // admin route's, so the two doors cannot drift into accepting different values for the same columns.
  // Three states: absent leaves it, null is "not answered", false is "she answered: she does not price".
  hasRate: z.boolean({ message: 'اختيار التسعير لازم يكون نعم أو لا.' }).nullable().optional(),
  minVoucherValue: z
    .number()
    .int({ message: 'أقل قيمة للفاوتشر لازم تكون رقم صحيح.' })
    .min(0, { message: 'أقل قيمة للفاوتشر ما ينفعش تكون بالسالب.' })
    .nullable()
    .optional(),
  collaborationTypes: z
    .array(z.enum(['PAID_CAMPAIGNS', 'FIELD_VISITS', 'PRODUCT_SHIPPING', 'VOUCHERS']))
    .max(4, { message: 'أنواع التعاون أربعة بس.' })
    .optional(),
  // hasLicense and licenseCategory are deliberately absent. A licence is a claim somebody verifies, and a
  // self-declared one is worse than none: those two are written by the admin route alone. A body that sends
  // them is not an error, it is simply not a thing she can say about herself - the keys are stripped before
  // the service sees them, so the stored value never moves.
});

/** Her own prices: one number per kind of work, and no currency field, because the currency is her
 * country's and not hers to pick. A null amount removes the price rather than storing zero. */
export const myRatesBody = z.object({
  rates: z
    .array(
      z.object({
        type: z.enum(['BRANCH_VISIT', 'DELIVERY_REVIEW', 'POST_SHARE', 'POST_PUBLISH']),
        amountNet: z.number().int().min(0).max(10_000_000).nullable(),
      }),
    )
    .min(1)
    .max(4),
});

const termsAcceptanceBody = z.object({
  /** The version the screen showed her, as published in the terms page document. */
  version: z.string().trim().min(1).max(120),
});

const myRatesSchema = z.object({
  currency: z.string().length(3),
  rates: z.array(z.object({ type: z.string(), amountNet: z.number().int() })),
});

export const myProfileSchema = z.object({
  id: z.string().uuid(),
  userId: z.string().uuid().nullable(),
  displayName: z.string(),
  countryCode: z.string().length(2),
  city: z.string().nullable(),
  gender: z.string().nullable(),
  bio: z.string().nullable(),
  birthYear: z.number().int().nullable(),
  birthDate: z.string().nullable(),
  address: z.string().nullable(),
  maritalStatus: z.string().nullable(),
  religion: z.string().nullable(),
  childrenCount: z.number().int().nullable(),
  nationalities: z.array(z.string()),
  languages: z.array(z.string()),
  profession: z.string().nullable(),
  socialSinceYear: z.number().int().nullable(),
  categories: z.array(z.string()),
  contentProfile: z.array(z.string()),
  isVerified: z.boolean(),
  isVisible: z.boolean(),
  /**
   * Her own credibility score, and the terms she accepted - hers to see, and the acceptance is the record the app
   * shows back to her. Sent since the columns existed, never declared.
   */
  credibilityScore: z.number().int().nullable().describe('Retired: never computed, always null - kept in the response only because old audit snapshots name it, not because a score is pending.'),
  termsAcceptedAt: z.coerce.date().nullable(),
  termsReceivedAt: z.coerce.date().nullable(),
  termsVersion: z.string().nullable(),
  // The platform's decision on her own account: PENDING until an operator approves it, and the app
  // shows her that state rather than an empty home screen with no explanation.
  approvalStatus: z.enum(['PENDING', 'APPROVED', 'REJECTED']),
  reviewedAt: z.coerce.date().nullable(),
  rejectionReason: z.string().nullable(),
  tier: z.string().nullable(),
  licenseStatus: z.string(),
  licenseNumber: z.string().nullable(),
  // The professional information the profile screen draws. They arrive in the response because the service
  // selects the row and spreads it; declaring them is what stops the published contract from reading as if
  // they were absent, and what keeps the next regeneration from hiding them again.
  hasLicense: z.boolean(),
  licenseCategory: z.string().nullable(),
  // What an operator verified about the licence, and the document itself as a short-lived signed link. The
  // stored key never appears in a response, exactly like the photo's.
  licenseIssuer: z.string().nullable(),
  licenseExpiresOn: z.string().nullable(),
  licenseDocumentUrl: z.string().nullable(),
  licenseDocumentExpiresAt: z.string().nullable(),
  // Null is "not answered", false is "she does not price": the screen draws a different thing for each.
  hasRate: z.boolean().nullable(),
  minVoucherValue: z.number().int().nullable(),
  collaborationTypes: z.array(z.string()),
  ratePerCampaignNet: z.number().int().nullable(),
  rateCurrency: z.string().length(3),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
  // The photo she chose for herself, signed for this read and short-lived, and null when she has none. The app
  // prefers it and falls back to the avatar her linked account gives her, so nobody without a photo sees a
  // change. The stored key never appears in a response: a key is not a link.
  avatarUrl: z.string().nullable(),
  avatarExpiresAt: z.string().nullable(),
  /**
   * Her linked accounts, in the shape the read sends: the account object carries its own status, formats,
   * credibility score, following and post count, and the card draws several of them. Declared here rather than
   * trimmed, because none of them is private and the portal already reads the raw payload.
   */
  accounts: z.array(
    accountSchema.extend({
      status: z.string(),
      formats: z.array(z.string()),
      credibilityScore: z.number().int().nullable().describe('Retired: never computed, always null - kept in the response only because old audit snapshots name it, not because a score is pending.'),
      following: z.number().int().nullable(),
      postsCount: z.number().int().nullable(),
      accountBio: z.string().nullable(),
      isVerified: z.boolean(),
      isVisible: z.boolean(),
      averageViews: z.number().int().nullable(),
      factsReadAt: z.coerce.date().nullable(),
    }),
  ),
});

/** What the app asks for before it uploads a photo: the type it will send, and how big it is. */
const photoTicketBody = z.object({
  // Any type reaches the service, which answers 415 with the sentence she reads. A closed enum here would
  // turn a refused picture into a schema error the app cannot show her.
  contentType: z.string().trim().min(1).max(100),
  byteSize: z.number().int().positive(),
});

const photoTicketSchema = z.object({
  url: z.string(),
  key: z.string(),
  method: z.literal('PUT'),
  expiresAt: z.string(),
  maxBytes: z.number().int(),
  allowedTypes: z.array(z.string()),
});

/** The key the app got back from the licence upload, once the bytes are actually in the store. */
const licenceSubmitBody = z.object({ key: z.string().min(1).max(400) });

/** The key the app got back from the ticket, once the bytes are actually in the store. */
const photoSubmitBody = z.object({ key: z.string().min(1).max(400) });

/** One linked account as her own screen reads it: the platform's figures, and the trend she is looking at. */
const linkedAccountSchema = z.object({
  id: z.string(),
  platform: z.string(),
  handle: z.string(),
  /** PENDING until the platform has proven the handle; no advertiser-facing read sees a PENDING row. */
  status: z.enum(['PENDING', 'VERIFIED']),
  formats: z.array(z.string()),
  followers: z.number().int(),
  engagementRate: z.number().nullable(),
  avgViews: z.number().int().nullable(),
  /** The account's own rating. Null when it has never been scored, never the person's score copied down. */
  avatarUrl: z.string().nullable(),
  /** Up to 15 daily readings, oldest first. */
  series: z.array(z.object({ day: z.string(), followers: z.number().int() })),
  /** Followers gained across the series. Null when there is only one reading: one point is not a delta. */
  delta: z.number().int().nullable(),
});

const linkAccountBody = z.object({
  platform: z.enum(PLATFORMS),
  /** As the person types it; an @ prefix is stripped rather than stored. */
  handle: z.string().trim().min(1).max(80),
});

@ApiTags('influencer')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('INFLUENCER')
@Controller('v1/influencer')
export class InfluencerMeController {
  constructor(private readonly influencers: InfluencersService) {}

  @ZodApi({ summary: 'The signed-in influencer profile', response: myProfileSchema })
  @Get('me')
  me(@Req() req: any) {
    return this.influencers.me(req.user.id);
  }

  @ZodApi({ summary: 'Ask for the ticket she uploads her profile photo through', body: photoTicketBody, response: photoTicketSchema })
  @HttpCode(200)
  @Post('profile/photo/ticket')
  photoTicket(@Req() req: any, @Body(new ZodPipe(photoTicketBody)) body: z.infer<typeof photoTicketBody>) {
    return this.influencers.photoTicket(req.user.id, body);
  }

  /**
   * The photo itself, posted here and written by the server.
   *
   * The door the web app uses, for the same reason the coverage one exists: a browser cannot PUT at the
   * private bucket, which has no CORS rule. The ticket above stays for a native client.
   */
  @ZodApi({
    summary: 'Upload her profile photo; the server writes it to object storage',
    multipart: { field: 'file' },
    response: z.object({ key: z.string(), bytes: z.number().int() }),
  })
  @Post('profile/photo/object')
  // The body guard is the schema's ceiling, not the current setting: multer's limit is fixed when the
  // route is built, and the setting itself is enforced in the service, with the sentence that names it.
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: UPLOAD_BODY_CEILING_BYTES } }))
  photoObject(@Req() req: any, @UploadedFile() file: any) {
    if (!file?.buffer?.length) throw new BadRequestException('No file was sent in the "file" field');
    return this.influencers.photoObject(req.user.id, {
      contentType: String(file.mimetype ?? 'application/octet-stream'),
      bytes: file.buffer,
    });
  }

  @ZodApi({ summary: 'Set her profile photo to the key she uploaded', body: photoSubmitBody, response: myProfileSchema })
  @HttpCode(200)
  @Put('me/photo')
  setPhoto(@Req() req: any, @Body(new ZodPipe(photoSubmitBody)) body: z.infer<typeof photoSubmitBody>) {
    return this.influencers.setPhoto(req.user.id, body.key);
  }

  @ZodApi({ summary: 'Remove her profile photo', response: myProfileSchema })
  @HttpCode(200)
  @Delete('me/photo')
  clearPhoto(@Req() req: any) {
    return this.influencers.clearPhoto(req.user.id);
  }

  /**
   * The licence document itself, posted here and written by the server.
   *
   * The same door her profile photo has, for the same reason: a browser cannot PUT at the private bucket.
   * A scan is a PDF as often as a photo, so the allowlist is the licence's own.
   */
  @ZodApi({
    summary: 'Upload her licence document; the server writes it to object storage',
    multipart: { field: 'file' },
    response: z.object({ key: z.string(), bytes: z.number().int() }),
  })
  @Post('me/licence/object')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: UPLOAD_BODY_CEILING_BYTES } }))
  licenceObject(@Req() req: any, @UploadedFile() file: any) {
    if (!file?.buffer?.length) throw new BadRequestException('No file was sent in the "file" field');
    return this.influencers.licenceObject(req.user.id, {
      contentType: String(file.mimetype ?? 'application/octet-stream'),
      bytes: file.buffer,
    });
  }

  @ZodApi({ summary: 'Put the licence document she uploaded on her profile', body: licenceSubmitBody, response: myProfileSchema })
  @HttpCode(200)
  @Put('me/licence')
  setLicenceDocument(@Req() req: any, @Body(new ZodPipe(licenceSubmitBody)) body: z.infer<typeof licenceSubmitBody>) {
    return this.influencers.setLicenceDocument(req.user.id, body.key);
  }

  /**
   * Her acceptance of the published terms, recorded server-side.
   *
   * `version` is what the screen showed her, and the route refuses it if the published page has moved on: the
   * acceptance is a record of a specific text, so agreeing to one that is no longer published is not an
   * acceptance of the current one. 200 rather than 201 - nothing is created at a new address, and the answer is
   * her profile, so the app unlocks from the server's own record instead of from its own optimism.
   */
  @ZodApi({
    summary: 'Record her acceptance of the published terms, once per account',
    body: termsAcceptanceBody,
    response: myProfileSchema,
    // The document derives 201 from POST, and `@HttpCode(200)` alone leaves that in place beside an empty 200 -
    // so a client reading the contract would look for the schema under a status the route never sends. `status`
    // is the decorator's own override, so this route can be honest without touching the shared shape that every
    // other 200-on-POST route still has.
    status: 200,
  })
  @HttpCode(200)
  @Post('me/terms')
  acceptTerms(@Req() req: any, @Body(new ZodPipe(termsAcceptanceBody)) body: z.infer<typeof termsAcceptanceBody>) {
    return this.influencers.acceptTerms(req.user.id, body);
  }

  @ZodApi({ summary: 'Update the signed-in influencer profile', body: profilePatch, response: myProfileSchema })
  @Patch('me')
  update(@Req() req: any, @Body(new ZodPipe(profilePatch)) body: any) {
    return this.influencers.updateMe(req.user.id, body);
  }

  @ZodApi({ summary: "Her own prices, one per post type, in her country's currency", response: myRatesSchema })
  @Get('me/rates')
  rates(@Req() req: any) {
    return this.influencers.myRates(req.user.id);
  }

  @ZodApi({ summary: 'Save her price for a post type, in her country\'s currency', body: myRatesBody, response: myRatesSchema })
  @Put('me/rates')
  setRates(@Req() req: any, @Body(new ZodPipe(myRatesBody)) body: any) {
    return this.influencers.setMyRates(req.user.id, body);
  }

  @ZodApi({ summary: 'The signed-in influencer linked accounts', response: z.array(linkedAccountSchema) })
  @Get('me/accounts')
  accounts(@Req() req: any) {
    return this.influencers.myAccounts(req.user.id);
  }

  @ZodApi({ summary: 'Link an account by platform and handle', body: linkAccountBody, response: linkedAccountSchema })
  @Post('me/accounts')
  linkAccount(@Req() req: any, @Body(new ZodPipe(linkAccountBody)) body: any) {
    return this.influencers.linkAccount(req.user.id, body);
  }
}
