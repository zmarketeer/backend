import { BadRequestException, Body, Controller, Get, Inject, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { DB, schema, type Db } from '../../db/db.js';
import { CountriesService } from '../countries/countries.service.js';
import { resolveRates } from '../campaigns/rates.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { journalRowSchema, toJournalRow } from '../notifications/journal.js';
import {
  AdminService,
  coverageReviewSchema,
  influencerPatchSchema,
  influencerRejectSchema,
  matrixSchema,
  organizationExportQuerySchema,
  organizationQuerySchema,
  pageQuerySchema,
  taxonomySchema,
} from './admin.service.js';
import { SettingsService } from './settings.service.js';
import { IntegrationsService } from './integrations.service.js';
import { InfluencersService } from '../influencers/influencers.service.js';
import { influencerDetailSchema } from '../influencers/influencers.controller.js';
import { markSettlementPaidSchema, reverseSettlementSchema, settlementLedgerSchema, settlementRowSchema, voidSettlementSchema } from '../campaigns/settlements.schema.js';

/**
 * The post's counters, as read off the post at the coverage's stored URL. Every figure is optional and
 * nullable on purpose: a read that could not reach a number leaves it out rather than sending a zero,
 * and a read that failed entirely sends only the note.
 */
const coverageMetricsSchema = z.object({
  views: z.number().int().nonnegative().nullable().optional(),
  likes: z.number().int().nonnegative().nullable().optional(),
  comments: z.number().int().nonnegative().nullable().optional(),
  // Why a figure is missing, in the reader's own words. Never a guess at the number.
  note: z.string().max(500).nullable().optional(),
});

/**
 * The console's notification centre, over the same journal the portal reads.
 *
 * The screen pages, filters by a period, searches, and draws five chips: البراندات والتغطيات,
 * التوثيق والتراخيص, المالية والنظام, غير مقروءة, الكل. The payload carries the categories and their
 * whole-window counts, never the chip names: a chip is a set over categories that each surface owns,
 * and the counts have to describe the whole kept window rather than the page, or a chip shrinks as
 * somebody scrolls.
 */
const adminNotificationQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  search: z.string().trim().min(1).max(120).optional(),
  unread: z.coerce.boolean().optional(),
  /**
   * A chip spans categories, so the filter takes more than one: `category` may repeat and
   * `categories` may be a comma list. Both are read as one filter for rows, total and counts, and a
   * single value still means a single category.
   */
  category: z.union([z.string(), z.array(z.string())]).optional(),
  categories: z.union([z.string(), z.array(z.string())]).optional(),
});

/**
 * The category filter as one list. `category` may repeat and `categories` may be a comma list; an
 * unknown name is refused rather than dropped, because a chip that silently loses a member lies.
 */
function notificationCategories(
  single?: string | string[],
  list?: string | string[],
): (typeof schema.notificationCategory.enumValues)[number][] | undefined {
  const raw = [...(Array.isArray(single) ? single : single ? [single] : []), ...(Array.isArray(list) ? list : list ? [list] : [])]
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter(Boolean);
  if (raw.length === 0) return undefined;
  const allowed = schema.notificationCategory.enumValues;
  const unknown = raw.filter((value) => !allowed.includes(value as never));
  if (unknown.length) throw new BadRequestException(`Unknown notification category: ${unknown.join(', ')}`);
  return [...new Set(raw)] as (typeof schema.notificationCategory.enumValues)[number][];
}

const adminNotificationPage = z.object({
  rows: z.array(journalRowSchema),
  page: z.number().int(),
  pageSize: z.number().int(),
  /** Rows the window holds, not the rows on this page. */
  total: z.number().int(),
  unread: z.number().int(),
  /** The same scope as the list, over every matching row: what the chips draw and the unread in that scope. */
  counts: z.object({
    total: z.number().int(),
    unread: z.number().int(),
    byCategory: z.record(z.string(), z.number().int()),
  }),
});

const countryPatch = z.object({
  campaignsEnabled: z.boolean().optional(),
  nameAr: z.string().min(1).optional(),
  nameEn: z.string().min(1).optional(),
  currency: z.string().length(3).optional(),
  // Basis points, so 14% is 1400 and 15% is 1500, and null clears it. A country with no rate set
  // answers null, never 0: the console says it in words instead of drawing a zero nobody chose.
  taxRateBp: z.number().int().min(0).max(10000).nullable().optional(),
  // VAT on or off for the country. Off is not the same as a zero rate: off means the line is not charged
  // at all, and a zero rate would say the country charges nothing, which is a different claim.
  vatEnabled: z.boolean().optional(),
  // The country's fee, or null to fall back to the global `billing.feeRateBp`. Never a silent zero.
  feeRateBp: z.number().int().min(0).max(10000).nullable().optional(),
  giftFeeAmount: z.number().int().min(0).nullable().optional(),
});


/** Admin list rows. Each is a join of the tables the console reads, declared as the wire shape. */
// Both switches take one boolean and nothing else, so a console cannot send a second field and have it
// silently ignored.
const organizationActiveSchema = z.object({ isActive: z.boolean() });

/**
 * The organization fields an operator maintains: the sign-in switch, the client's own registration
 * number, and the staff account that looks after them. Every field optional so a save that touches one
 * does not have to restate the others, and at least one required so an empty body is refused.
 */
const createOrganizationBrandSchema = z.object({
  name: z.string().min(2).max(120),
  countryCode: z.string().length(2),
});

const organizationPatchSchema = z
  .object({
    isActive: z.boolean().optional(),
    // Free text: the shape of a registration number is the country's business, and a format invented
    // here would refuse a real one. Empty string clears it.
    commercialRegister: z.string().trim().max(80).nullable().optional(),
    accountManagerUserId: z.string().uuid().nullable().optional(),
    // The organization's own words, as the client gives them. A thousand characters is a paragraph a
    // person reads on a profile, not a page: longer than that stops being a summary of the client.
    about: z.string().trim().max(1000).nullable().optional(),
    // A real URL or nothing. Empty string clears it, the same way the register does.
    website: z.string().trim().url().max(300).nullable().optional(),
    // The whole list, replaced in one save: the console draws the rows and saves what it drew, so a
    // handle removed on screen is a handle removed here.
    accounts: z
      .array(z.object({ platform: z.enum(['INSTAGRAM', 'TIKTOK', 'SNAPCHAT', 'YOUTUBE', 'X', 'FACEBOOK']), handle: z.string().trim().min(1).max(80) }))
      .max(12)
      .optional(),
    // A person's decision. True records who set it and when; false clears both, because a badge with no
    // trace of its author is exactly the kind of claim this platform does not make.
    verified: z.boolean().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, 'Nothing to update');

/**
 * One organization as the console reads it: the same shape on the read and on the save.
 */
const organizationDetailSchema = z.object({
      id: z.string().uuid(),
      name: z.string(),
      isActive: z.boolean(),
      // The row's own created_at: the organization's registration date, not a derived one.
      createdAt: z.coerce.date(),
      owner: z.object({ id: z.string().uuid(), name: z.string(), email: z.string() }),
      brandCount: z.number().int(),
      branchCount: z.number().int(),
      campaignCount: z.number().int(),
      /** Stored on the organization. Null means nobody has entered it, not that it does not exist. */
      commercialRegister: z.string().nullable(),
      /** The staff account that looks after this client. Null means nobody is assigned. */
      accountManager: z.object({ id: z.string().uuid(), name: z.string(), email: z.string() }).nullable(),
      /** The organization's own words. Null until the client gives them. */
      about: z.string().nullable(),
      website: z.string().nullable(),
      /** Where the organization itself publishes. Empty means none recorded. */
      accounts: z.array(z.object({ platform: z.string(), handle: z.string() })),
      /** Set by a person, with the trace of who and when. Never inferred from anything. */
      verified: z.object({ isVerified: z.boolean(), at: z.string().nullable(), by: z.string().nullable() }),
      /**
       * Whether the client pays on time. Null until the settlement ledger exists to measure it: a
       * percentage with no source behind it would be a number this platform cannot stand behind.
       */
      paymentCommitmentPct: z.number().int().nullable(),
      /**
       * What the client has been charged, one row per currency. Never one number: the platform takes
       * money in a campaign's own currency and has no exchange rate, so a single total would be a sum
       * of different things.
       */
      totalSpend: z.array(z.object({ currency: z.string().length(3), amount: z.number().int(), paid: z.number().int() })),
      /**
       * Follower growth around campaigns, from the snapshot a campaign takes before it runs and the
       * one it takes after. Null until a campaign has both readings.
       */
      brandGrowth: z
        .object({ campaigns: z.number().int(), beforeAvg: z.number().int(), afterAvg: z.number().int(), deltaAvg: z.number().int() })
        .nullable(),
    });

const organizationRow = z.object({
  id: z.string().uuid(),
  name: z.string(),
  // The sign-in switch. Off refuses every account under this organization, and nothing else.
  isActive: z.boolean(),
  createdAt: z.coerce.date(),
  brandCount: z.number().int(),
  branchCount: z.number().int(),
});

const brandRow = z.object({
  id: z.string().uuid(),
  name: z.string(),
  industry: z.string(),
  organizationId: z.string().uuid(),
  organizationName: z.string(),
  branchCount: z.number().int(),
  campaignCount: z.number().int(),
  currencies: z.array(z.string().length(3)),
});

const branchRow = z.object({
  id: z.string().uuid(),
  name: z.string(),
  city: z.string(),
  phone: z.string().nullable(),
  countryCode: z.string().length(2),
  currency: z.string().length(3),
  isDefault: z.boolean(),
  isActive: z.boolean(),
  brandName: z.string(),
  organizationName: z.string(),
});

const adminCampaignRow = z.object({
  id: z.string().uuid(),
  name: z.string(),
  status: z.string(),
  // A campaign can exist with no budget: the column is nullable and the console says «لا ميزانية محددة».
  // Declaring it required made the console print its failed-read wording over a campaign that simply
  // has no budget, which reads as a broken read rather than an absent figure.
  budget: z.number().nullable(),
  currency: z.string().length(3),
  startsOn: z.string(),
  endsOn: z.string(),
  brandName: z.string(),
  organizationName: z.string(),
  invitationCount: z.number().int(),
  pendingCoverages: z.number().int(),
  /** The reviewer's note when the campaign was sent back, null otherwise. */
  decisionReason: z.string().nullable(),
});

const adminCoverageRow = z.object({
  id: z.string().uuid(),
  platform: z.string(),
  format: z.string(),
  url: z.string().nullable(),
  status: z.string(),
  /** True when a later submission for the same deliverable replaced this row. */
  superseded: z.boolean(),
  feedback: z.string().nullable(),
  // The post's counters, as the platform recorded them. Null means nobody read the post yet, never
  // zero, and `metricsNote` is the row's own sentence saying why a figure is missing.
  views: z.number().int().nullable(),
  likes: z.number().int().nullable(),
  comments: z.number().int().nullable(),
  metricsReadAt: z.coerce.date().nullable(),
  metricsNote: z.string().nullable(),
  createdAt: z.coerce.date(),
  reviewedAt: z.coerce.date().nullable(),
  influencerName: z.string(),
  campaignName: z.string(),
  brandName: z.string(),
  branchName: z.string().nullable(),
});

const adminInfluencerRow = z.object({
  id: z.string().uuid(),
  displayName: z.string(),
  // The login account's state, null when the profile has no account at all. The console draws its
  // suspend switch from this and cannot offer one on a null.
  isActive: z.boolean().nullable(),
  countryCode: z.string().length(2),
  city: z.string().nullable(),
  // On the row for the review pane: the person's own words, how she describes herself, and the year
  // she was born. All three are columns and all three are served; the document was the thing omitting them.
  bio: z.string().nullable(),
  gender: z.string().nullable(),
  birthYear: z.number().int().nullable(),
  categories: z.array(z.string()),
  contentProfile: z.array(z.string()),
  tier: z.string().nullable(),
  licenseStatus: z.string(),
  licenseNumber: z.string().nullable(),
  // Who issued it, when it stops being one, and the document itself: the number alone cannot be checked.
  licenseIssuer: z.string().nullable(),
  licenseExpiresOn: z.string().nullable(),
  licenseDocumentKey: z.string().nullable(),
  hasLicense: z.boolean(),
  licenseCategory: z.string().nullable(),
  hasRate: z.boolean(),
  minVoucherValue: z.number().int().nullable(),
  collaborationTypes: z.array(z.string()),
  isVerified: z.boolean(),
  isVisible: z.boolean(),
  approvalStatus: z.enum(['PENDING', 'APPROVED', 'REJECTED']),
  reviewedAt: z.coerce.date().nullable(),
  rejectionReason: z.string().nullable(),
  ratePerCampaignNet: z.number().int().nullable(),
  rateCurrency: z.string().length(3),
  followers: z.number().int(),
  createdAt: z.coerce.date(),
  // Followers is per account and the console reads it, so the document says so rather than
  // describing a pair and letting the screen discover a third field.
  accounts: z.array(z.object({ platform: z.string(), handle: z.string(), followers: z.number().int() })),
});

const paged = (item: z.ZodType) =>
  z.object({ items: z.array(item), page: z.number().int(), pageSize: z.number().int(), total: z.number().int() });

const countryRow = z.object({
  code: z.string().length(2),
  nameAr: z.string(),
  nameEn: z.string(),
  currency: z.string().length(3),
  campaignsEnabled: z.boolean(),
  // The country's own VAT rate, in basis points, null when it has none. Beside it is the switch: a
  // country can carry a rate with VAT off, and that is a different state from having no rate at all.
  taxRateBp: z.number().int().nullable(),
  vatEnabled: z.boolean(),
  // The country's own platform fee, null when it has none, in which case the campaign is priced with the
  // global `billing.feeRateBp`. The console has to be able to tell those two apart, so the row carries
  // both this and the rate that actually applies.
  feeRateBp: z.number().int().nullable(),
  // The fee a campaign in this country is really charged, and where it came from. Blank in the field above
  // with 'global' here means the global rate applies - the number the screen can print beside the blank
  // instead of leaving a reader to know the rule.
  effectiveFeeRateBp: z.number().int().nullable(),
  feeRateSource: z.enum(['country', 'global', 'unset']),
  // The one state a blank must not be shown for: no country rate and no global rate means nothing is
  // charged and the total is unknown, not zero. A sentence, because a screen shows it to a person.
  feeRateWarning: z.string().nullable(),
  // The fixed fee a gift campaign charges per participating influencer, in this country's currency. Null
  // when the country has not set one, and a gift campaign there refuses to price rather than being free.
  giftFeeAmount: z.number().int().nullable(),
});

// The document is the list of settings the console can draw a screen for, so every key the service
// returns has to be named here. Follower bands and industries were both missing: the service served
// them, the console's contract did not admit they existed, and nothing could be built against them.
const settingsSchema = z.object({
  // A key whose stored value no longer parses is named here, so the console can say which card is
  // stale instead of losing the screen. Its schema default is served in the key's own field.
  unreadable: z.array(z.object({ key: z.string(), message: z.string() })).optional(),
  matrix: z.unknown(),
  taxonomies: z.unknown(),
  tiers: z.unknown(),
  features: z
    .unknown()
    .describe(
      'Feature switches. chat is live. supportTicketSystem does nothing: there is no ticket endpoint behind it, so leaving it on promises a log that does not exist. supportContactUrl is the link the help screen offers instead.',
    ),
  discovery: z.unknown(),
  billing: z.unknown(),
  invitations: z.unknown(),
  wallet: z.unknown(),
  auth: z.unknown(),
  uploads: z.unknown(),
  storage: z
    .unknown()
    .describe(
      'How long a link the API signs stays good, and how long an upload ticket does. Both are capped at an hour: shorten freely, lengthen only to something defensible.',
    ),
  lists: z
    .unknown()
    .describe('One page size for the lists that draw it: the campaign list and the audit log. The report endpoint reads it for its top rows, but no screen renders a leaderboard yet.'),
  influencers: z.unknown().describe('How long an influencer waits before she may ask for verification again after a rejection.'),
  team: z.unknown().describe('How long an invitation to a teammate stays good.'),
  chat: z.unknown().describe('The longest message a chat carries. The hard ceiling is 10,000 characters; this is the number the send path enforces and names in its refusal.'),
  urls: z.unknown(),
  visits: z.unknown(),
  notifications: z.unknown(),
  otp: z.unknown(),
  followerBands: z.unknown(),
  industries: z.unknown(),
});

const campaignQuery = pageQuerySchema.extend({ status: z.string().optional() });

// The organization pane lists the brands that belong to it, so the brand page has to be askable by
// organization rather than filtered in the browser after a page of everything.
// The industry filter is the brand's own column, matched exactly: the console offers the vocabulary it
// already reads from /v1/admin/industries, so a value outside it narrows to nothing rather than
// guessing at a near match.
const brandQuery = pageQuerySchema.extend({ organizationId: z.string().uuid().optional(), industry: z.string().optional() });

// The same filter on branches: an organization's header states a branch count, and it can only do that
// from a count over the whole set rather than from the rows that happened to fit one page.
const branchQuery = pageQuerySchema.extend({ organizationId: z.string().uuid().optional() });

// Coverages carry both the campaign and the person, so they are the honest source for a person's
// "latest campaigns and coverages" rather than a per-influencer campaign filter invented for a heading.
const coverageQuery = pageQuerySchema.extend({
  status: z.string().optional(),
  platform: z.string().optional(),
  influencerId: z.string().uuid().optional(),
});

const listQuery = pageQuerySchema.extend({
  q: z.string().max(120).optional(),
  licenseStatus: z.string().optional(),
  isVerified: z.enum(['true', 'false']).optional(),
  approvalStatus: z.enum(['PENDING', 'APPROVED', 'REJECTED']).optional(),
  // Two codes the console's influencer filters send: the content profile she was classified under, and
  // the platform she has an account on. Both match exactly, and an unknown code narrows to nothing.
  contentProfile: z.string().optional(),
  platform: z.string().optional(),
});

/**
 * One delivery attempt, as the console shows it. The token is cut to its last six characters: enough
 * to tell two handsets apart, never enough to send to one.
 */
const pushDeliveryRow = z.object({
  id: z.string().uuid(),
  createdAt: z.coerce.date(),
  status: z.string(),
  platform: z.string(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  providerMessageId: z.string().nullable(),
  notificationId: z.string().uuid().nullable(),
  notificationTitle: z.string().nullable(),
  notificationCategory: z.string().nullable(),
  userEmail: z.string().nullable(),
  tokenTail: z.string().nullable(),
});

const pushDeliveryQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  status: z.enum(['SENT', 'FAILED', 'SKIPPED']).optional(),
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
    private readonly profiles: InfluencersService,
    private readonly notifications: NotificationsService,
    private readonly integrations: IntegrationsService,
    @Inject(DB) private readonly db: Db,
  ) {}

  @ZodApi({
    summary: 'Platform counters, the same numbers the console tiles read',
    response: z.object({
      organizations: z.number().int(),
      brands: z.number().int(),
      active_branches: z.number().int(),
      influencers: z.number().int(),
      verified_influencers: z.number().int(),
      licensed_influencers: z.number().int(),
      active_campaigns: z.number().int(),
      invitations: z.number().int(),
      pending_coverages: z.number().int(),
      pending_influencers: z.number().int(),
      pending_verifications: z.number().int(),
    }),
  })
  @Get('stats')
  stats() {
    return this.admin.stats();
  }

  /**
   * One campaign for the console's detail screen. Declared before nothing else matches it: the admin
   * campaign list is a different path, so this cannot be shadowed by it.
   *
   * 404 means one thing here: there is no campaign with that id. A read that fails is a 500, because the
   * screen refuses to call a failed read a missing campaign and must not be handed the chance.
   */
  @ZodApi({
    summary: 'One campaign: its own row, its types and its branches, with the list counts',
    response: z.object({
      id: z.string().uuid(),
      name: z.string(),
      status: z.string(),
      decisionReason: z.string().nullable(),
      startsOn: z.string().nullable(),
      endsOn: z.string().nullable(),
      currency: z.string(),
      budget: z.number().int().nullable(),
      brief: z.string().nullable(),
      landingUrl: z.string().nullable(),
      paymentModel: z.string().nullable(),
      // Cash or gift, on the campaign row itself: a console that has to infer it from a zero cost is
      // guessing on a money screen.
      compensation: z.string(),
      amountPerInfluencer: z.number().int().nullable(),
      createdAt: z.coerce.date(),
      brandName: z.string(),
      organizationName: z.string(),
      invitationCount: z.number().int(),
      pendingCoverages: z.number().int(),
      types: z.array(z.string()),
      branches: z.array(z.object({ id: z.string().uuid(), name: z.string(), city: z.string().nullable() })),
      // The campaign's top influencers by approved coverage, with the campaign's own influencer count
      // beside them: the same block the brand report returns, from the same query.
      topInfluencers: z.object({
        items: z.array(
          z.object({
            influencerId: z.string().uuid(),
            displayName: z.string(),
            approvedCoverages: z.number().int(),
            platforms: z.array(z.string()),
            clicks: z.number().int(),
          }),
        ),
        total: z.number().int(),
        limit: z.number().int(),
      }),
    }),
  })
  @Get('campaigns/:id')
  campaign(@Param('id', ParseUUIDPipe) id: string) {
    return this.admin.campaign(id);
  }

  @ZodApi({
    summary: "One campaign's settlement ledger: the rows and the totals above them",
    response: settlementLedgerSchema,
  })
  @Get('campaigns/:id/settlements')
  settlements(@Param('id', ParseUUIDPipe) id: string) {
    return this.admin.settlements(id);
  }

  @ZodApi({
    summary: 'Update an organization: the sign-in switch, the register, the manager, its own words, its handles and the badge',
    // The body the pipe actually validates, not the one field the switch uses: a spec that advertises
    // only `isActive` on a route that takes six fields is the spec lying about its own endpoint.
    body: organizationPatchSchema,
    // The save answers with the row it wrote, in the same shape as the read.
    response: organizationDetailSchema,
  })
  @Patch('organizations/:id')
  updateOrganization(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(organizationPatchSchema)) body: z.infer<typeof organizationPatchSchema>,
  ) {
    return this.admin.updateOrganization(id, body, req.user.id);
  }

  @ZodApi({
    summary: 'Add a brand to an organization, with the default branch its currency comes from',
    body: createOrganizationBrandSchema,
    response: z.object({
      id: z.string().uuid(),
      name: z.string(),
      organizationId: z.string().uuid(),
      branchId: z.string().uuid(),
      countryCode: z.string().length(2),
      currency: z.string().length(3),
    }),
  })
  @Post('organizations/:id/brands')
  createOrganizationBrand(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(createOrganizationBrandSchema)) body: z.infer<typeof createOrganizationBrandSchema>,
  ) {
    return this.admin.createOrganizationBrand(id, body, req.user.id);
  }

  @ZodApi({
    summary: 'Suspend or restore a platform admin account, refusing self-lockout and the last active admin',
    body: organizationActiveSchema,
    response: z.object({ id: z.string().uuid(), isActive: z.boolean() }),
  })
  @Patch('staff/:id')
  updateStaff(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(organizationActiveSchema)) body: z.infer<typeof organizationActiveSchema>,
  ) {
    return this.admin.updateStaffActive(id, body.isActive, req.user.id);
  }

  @ZodApi({
    summary: "One campaign's invitations, with the moment each agreement was accepted",
    response: z.object({
      items: z.array(
        z.object({
          id: z.string().uuid(),
          status: z.string(),
          executionStatus: z.string(),
          offerNet: z.number().int().nullable(),
          // Null on every invitation completed before the column existed. The console says unknown.
          acceptedAt: z.coerce.date().nullable(),
          visitAt: z.coerce.date().nullable(),
          checkedInAt: z.coerce.date().nullable(),
          expiresAt: z.coerce.date().nullable(),
          createdAt: z.coerce.date(),
          influencerId: z.string().uuid(),
          influencerName: z.string(),
          branchName: z.string().nullable(),
          coverageCount: z.number().int(),
        }),
      ),
      total: z.number().int(),
    }),
  })
  @Get('campaigns/:id/invitations')
  campaignInvitations(@Param('id', ParseUUIDPipe) id: string) {
    return this.admin.campaignInvitations(id);
  }

  @ZodApi({
    summary: 'Mark a payable settlement paid. One row, one payment; a second attempt is a conflict',
    body: markSettlementPaidSchema,
    response: settlementRowSchema,
  })
  @Post('settlements/:id/mark-paid')
  markSettlementPaid(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(markSettlementPaidSchema)) body: z.infer<typeof markSettlementPaidSchema>,
    @Req() req: any,
  ) {
    return this.admin.markSettlementPaid(id, req.user.id, body);
  }

  @ZodApi({
    summary: 'Reverse a payment: the paid row stays as it was and a new payable row owes the amount again',
    body: reverseSettlementSchema,
    response: settlementRowSchema,
  })
  @Post('settlements/:id/reverse')
  reverseSettlement(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(reverseSettlementSchema)) body: z.infer<typeof reverseSettlementSchema>,
    @Req() req: any,
  ) {
    return this.admin.reverseSettlement(id, req.user.id, body);
  }

  @ZodApi({
    summary: 'Void a settlement that will never be paid, with the reason a person reads',
    body: voidSettlementSchema,
    response: settlementRowSchema,
  })
  @Post('settlements/:id/void')
  voidSettlement(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(voidSettlementSchema)) body: z.infer<typeof voidSettlementSchema>,
    @Req() req: any,
  ) {
    return this.admin.voidSettlement(id, req.user.id, body);
  }

  @ZodApi({
    summary: 'The three counts the reports screen opens with: completed campaigns, invitations sent and accepted',
    response: z.object({
      completedCampaigns: z.number().int(),
      invitations: z.object({ sent: z.number().int(), accepted: z.number().int() }),
    }),
  })
  @Get('reports/summary')
  reportsSummary() {
    return this.admin.reportsSummary();
  }

  @ZodApi({
    summary: 'One page of platform staff, with the total',
    query: pageQuerySchema,
    response: z.object({
      items: z.array(
        z.object({
          id: z.string().uuid(),
          fullName: z.string(),
          email: z.string(),
          // The platform has one staff role; the field is here so a screen can render the word rather
          // than assume it, and so a second role would not need a new shape.
          role: z.string(),
          isActive: z.boolean(),
          createdAt: z.coerce.date(),
          // Derived from the newest refresh token issued to this person, not a recorded last-seen fact.
          lastSessionAt: z.coerce.date().nullable(),
        }),
      ),
      page: z.number().int(),
      pageSize: z.number().int(),
      total: z.number().int(),
    }),
  })
  @Get('staff')
  staff(@Query(new ZodPipe(pageQuerySchema)) query: z.infer<typeof pageQuerySchema>) {
    return this.admin.staff(query);
  }

  @ZodApi({
    summary: 'One page of organizations, with their brand and branch counts and the total',
    query: organizationQuerySchema,
    response: z.object({
      items: z.array(organizationRow),
      page: z.number().int(),
      pageSize: z.number().int(),
      total: z.number().int(),
    }),
  })
  @Get('organizations')
  organizations(@Query(new ZodPipe(organizationQuerySchema)) query: z.infer<typeof organizationQuerySchema>) {
    return this.admin.organizations(query);
  }

  /**
   * The clients list as a file. Declared before `organizations/:id`, because a path segment is matched in
   * the order the routes are declared and `export` would otherwise be read as an organization id.
   *
   * It answers text/csv, not JSON, and the document says so: `produces` is what keeps the published
   * schema honest about the bytes a caller actually gets back.
   */
  @ZodApi({
    summary: 'Every organization matching the list filters, as a CSV file',
    query: organizationExportQuerySchema,
    response: z.string(),
    produces: 'text/csv',
  })
  @Get('organizations/export')
  async organizationsExport(
    @Query(new ZodPipe(organizationExportQuerySchema)) query: z.infer<typeof organizationExportQuerySchema>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { csv } = await this.admin.organizationsCsv(query);
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="organizations-${stamp}.csv"`);
    return csv;
  }

  @ZodApi({
    summary: "One organization: its registration date, its owner, its counts, and what it has spent",
    response: organizationDetailSchema,
  })
  @Get('organizations/:id')
  organization(@Param('id', ParseUUIDPipe) id: string) {
    return this.admin.organization(id);
  }

  @ZodApi({
    summary: 'One page of brands, with the total',
    query: brandQuery,
    response: z.object({ items: z.array(brandRow), page: z.number().int(), pageSize: z.number().int(), total: z.number().int() }),
  })
  @Get('brands')
  brands(@Query(new ZodPipe(brandQuery)) query: z.infer<typeof brandQuery>) {
    return this.admin.brands(query);
  }

  @ZodApi({
    summary: 'One brand, with the fields its list row leaves to the page',
    response: z.object({
      id: z.string().uuid(),
      name: z.string(),
      industry: z.string().nullable(),
      socialHandle: z.string().nullable(),
      createdAt: z.coerce.date(),
      organizationId: z.string().uuid(),
      organizationName: z.string(),
      branchCount: z.number().int(),
      campaignCount: z.number().int(),
      currencies: z.array(z.string().length(3)),
    }),
  })
  @Get('brands/:id')
  brand(@Param('id', ParseUUIDPipe) id: string) {
    return this.admin.brand(id);
  }

  @ZodApi({ summary: 'One page of branches, with the total', query: branchQuery, response: paged(branchRow) })
  @Get('branches')
  branches(@Query(new ZodPipe(branchQuery)) query: z.infer<typeof branchQuery>) {
    return this.admin.branches(query);
  }

  @ZodApi({
    summary: 'One branch, with the address and coordinates the list row does not carry',
    response: z.object({
      id: z.string().uuid(),
      name: z.string(),
      countryCode: z.string(),
      city: z.string().nullable(),
      address: z.string().nullable(),
      phone: z.string().nullable(),
      latitude: z.number().nullable(),
      longitude: z.number().nullable(),
      currency: z.string(),
      isDefault: z.boolean(),
      isActive: z.boolean(),
      createdAt: z.coerce.date(),
      updatedAt: z.coerce.date(),
      brandId: z.string().uuid(),
      brandName: z.string(),
      organizationId: z.string().uuid(),
      organizationName: z.string(),
    }),
  })
  @Get('branches/:id')
  branch(@Param('id', ParseUUIDPipe) id: string) {
    return this.admin.branch(id);
  }

  @ZodApi({
    summary: 'The opening and visit hours of a branch, as the brand-scope read returns them',
    response: {
      schema: z.object({
        id: z.string().uuid(),
        branchId: z.string().uuid(),
        kind: z.string(),
        dayOfWeek: z.number().int(),
        isClosed: z.boolean(),
        opensAt: z.string().nullable(),
        closesAt: z.string().nullable(),
      }),
      isArray: true,
    },
  })
  @Get('branches/:id/working-hours')
  branchWorkingHours(@Param('id', ParseUUIDPipe) id: string) {
    return this.admin.branchWorkingHours(id);
  }

  @ZodApi({
    summary: 'The bookable visit windows of a branch, as the brand-scope read returns them',
    response: {
      schema: z.object({
        id: z.string().uuid(),
        branchId: z.string().uuid(),
        dayOfWeek: z.number().int(),
        startsAt: z.string(),
        endsAt: z.string(),
        maxVisitors: z.number().int(),
      }),
      isArray: true,
    },
  })
  @Get('branches/:id/visit-windows')
  branchVisitWindows(@Param('id', ParseUUIDPipe) id: string) {
    return this.admin.branchVisitWindows(id);
  }

  @ZodApi({ summary: 'Influencer directory, paged and filterable', query: listQuery, response: paged(adminInfluencerRow) })
  @Get('influencers')
  influencers(@Query(new ZodPipe(listQuery)) query: z.infer<typeof listQuery>) {
    return this.admin.influencers(query);
  }

  @ZodApi({
    summary: 'One influencer in the brand profile shape: accounts, 15-day series, forecast and lookalikes',
    response: influencerDetailSchema,
  })
  @Get('influencers/:id/detail')
  influencerDetail(@Param('id', ParseUUIDPipe) id: string) {
    // The console reads the same computation the brand portal does, scoped to nobody: an admin is not
    // a brand, so the profile is not filtered to the discoverable ones and the worked-with count is
    // across every brand. Writing a second implementation would let the two screens drift.
    return this.profiles.detail(null, id);
  }

  @ZodApi({ summary: 'One influencer, for the verification review pane', response: adminInfluencerRow })
  @Get('influencers/:id')
  influencer(@Param('id', ParseUUIDPipe) id: string) {
    return this.admin.influencerById(id);
  }

  @ZodApi({ summary: 'Verify, license or hide an influencer', body: influencerPatchSchema, response: adminInfluencerRow })
  @Patch('influencers/:id')
  updateInfluencer(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(influencerPatchSchema)) body: z.infer<typeof influencerPatchSchema>) {
    return this.admin.updateInfluencer(id, body, req.user.id);
  }

  @ZodApi({ summary: 'Approve a self-signed-up influencer, which puts her in front of advertisers', response: adminInfluencerRow })
  @Post('influencers/:id/approve')
  approveInfluencer(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.admin.approveInfluencer(id, req.user.id);
  }

  @ZodApi({
    summary: 'Refuse a self-signed-up influencer, with the reason she is shown',
    body: influencerRejectSchema,
    response: adminInfluencerRow,
  })
  @Post('influencers/:id/reject')
  rejectInfluencer(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(influencerRejectSchema)) body: z.infer<typeof influencerRejectSchema>) {
    return this.admin.rejectInfluencer(id, body, req.user.id);
  }

  @ZodApi({ summary: 'One page of campaigns, with the total', query: campaignQuery, response: paged(adminCampaignRow) })
  @Get('campaigns')
  campaigns(@Query(new ZodPipe(campaignQuery)) query: z.infer<typeof campaignQuery>) {
    return this.admin.campaigns(query);
  }

  @ZodApi({ summary: 'One page of the coverage moderation queue, with the total', query: coverageQuery, response: paged(adminCoverageRow) })
  @Get('coverages')
  coverages(@Query(new ZodPipe(coverageQuery)) query: z.infer<typeof coverageQuery>) {
    return this.admin.coverages(query);
  }

  @ZodApi({ summary: 'Moderate a coverage', body: coverageReviewSchema, response: adminCoverageRow })
  @Patch('coverages/:id')
  reviewCoverage(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(coverageReviewSchema)) body: z.infer<typeof coverageReviewSchema>,
  ) {
    return this.admin.reviewCoverage(id, body, req.user.id);
  }

  /**
   * TEMPORARY until the scraping worker exists. Nothing collects a post's counters yet, and the card
   * must not show a figure nobody read, so the platform records what it read by hand: the values it
   * could read, the moment it read them, and the reason for anything it could not. The worker replaces
   * this route and the brand never writes here. A read that failed sends the note alone, which leaves
   * the figures null instead of turning an unread post into a post with zero views.
   */
  @ZodApi({
    summary: 'Record the post counters read from a coverage URL (temporary, until the collector exists)',
    body: coverageMetricsSchema,
    response: z.object({
      id: z.string().uuid(),
      views: z.number().int().nullable(),
      likes: z.number().int().nullable(),
      comments: z.number().int().nullable(),
      metricsReadAt: z.coerce.date().nullable(),
      metricsNote: z.string().nullable(),
    }),
  })
  @Post('coverages/:id/metrics')
  async coverageMetrics(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(coverageMetricsSchema)) body: z.infer<typeof coverageMetricsSchema>,
  ) {
    const [row] = await this.db
      .update(schema.coverages)
      .set({
        views: body.views ?? null,
        likes: body.likes ?? null,
        comments: body.comments ?? null,
        metricsReadAt: new Date(),
        metricsNote: body.note ?? null,
      })
      .where(eq(schema.coverages.id, id))
      .returning({
        id: schema.coverages.id,
        views: schema.coverages.views,
        likes: schema.coverages.likes,
        comments: schema.coverages.comments,
        metricsReadAt: schema.coverages.metricsReadAt,
        metricsNote: schema.coverages.metricsNote,
      });
    if (!row) throw new NotFoundException('Coverage not found');
    return row;
  }

  @ZodApi({
    summary: 'Recent push attempts: what left, what the provider answered, and for whom',
    query: pushDeliveryQuery,
    response: z.object({ items: z.array(pushDeliveryRow), total: z.number().int(), page: z.number().int(), pageSize: z.number().int() }),
  })
  @Get('push-deliveries')
  pushDeliveries(@Query(new ZodPipe(pushDeliveryQuery)) query: z.infer<typeof pushDeliveryQuery>) {
    return this.admin.pushDeliveries(query);
  }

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
    // The same setting the brand portal's sector dropdown reads, so the console's filter cannot drift
    // from the values brands actually store, and no Arabic label is typed into a component.
    return this.settings.get('industries');
  }

  @ZodApi({
    summary: 'Which integrations this deployment has credentials for, and nothing about the credentials',
    response: z.object({
      items: z.array(z.object({ platform: z.string(), configured: z.boolean() })),
    }),
  })
  @Get('integrations')
  integrationsList() {
    return { items: this.integrations.list() };
  }

  @ZodApi({ summary: 'Every country with its campaign toggle and the fee that actually applies', response: { schema: countryRow, isArray: true } })
  @Get('countries')
  async countriesList() {
    const [rows, billing] = await Promise.all([this.countries.listAll(), this.settings.get('billing')]);
    // The same `resolveRates` the pricing uses, so a screen and an invoice cannot disagree about which
    // rate answered. Additive: the stored `feeRateBp` stays exactly as it was saved.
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

  @ZodApi({
    summary: "The devices one account has registered for push, and a sentence when it has none",
    response: z.object({
      userId: z.string().uuid(),
      devices: z.array(
        z.object({
          id: z.string().uuid(),
          platform: z.string(),
          registeredAt: z.coerce.date(),
          lastSeenAt: z.coerce.date().nullable(),
        }),
      ),
      /** Null when there is at least one device; a sentence when there is none. */
      note: z.string().nullable(),
    }),
  })
  @Get('users/:id/devices')
  userDevices(@Param('id', ParseUUIDPipe) id: string) {
    return this.admin.userDevices(id);
  }

  @ZodApi({
    summary: 'The notification centre page: rows, the whole-window category counts, the unread total',
    query: adminNotificationQuery,
    response: adminNotificationPage,
  })
  @Get('notifications')
  async notificationFeed(@Req() req: any, @Query(new ZodPipe(adminNotificationQuery)) q: z.infer<typeof adminNotificationQuery>) {
    const { rows, unread, counts, total, page, pageSize } = await this.notifications.list(req.user.id, {
      categories: notificationCategories(q.category, q.categories),
      from: q.from,
      to: q.to,
      search: q.search,
      unreadOnly: q.unread,
      page: q.page,
      pageSize: q.pageSize,
    });
    return { rows: rows.map(toJournalRow), page, pageSize, total, unread, counts };
  }
}
