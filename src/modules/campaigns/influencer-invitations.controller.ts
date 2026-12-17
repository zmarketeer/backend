import { Body, ConflictException, Controller, Get, Inject, NotFoundException, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import QRCode from 'qrcode';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { and, asc, desc, eq, inArray, isNotNull, notInArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { asHHMM, zonedVisitSlot } from '../../common/local-day.js';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { DB, schema, type Db } from '../../db/db.js';
import { InfluencersService } from '../influencers/influencers.service.js';
import { SettingsService } from '../platform/settings.service.js';
import { withLate } from './lateness.js';
import { CampaignsService } from './campaigns.service.js';


/**
 * The campaign states an influencer must never hold an invitation for. A draft has not been paid for
 * and has not gone live, so what it carries is a queue the brand is still assembling, not an offer:
 * the invite route refuses a campaign that is not active for the same reason, and the release step
 * creates those invitations only when the campaign goes live. A seeded or stray row in one of these
 * states must not reach her list, and must not be acceptable, bookable or declinable either.
 */
const NOT_LIVE_CAMPAIGN_STATES = ['DRAFT', 'AWAITING_APPROVAL', 'AWAITING_PAYMENT'] as const;

/** What the app's offers list shows for each invitation. */
const offerRowSchema = z.object({
  id: z.string().uuid(),
  status: z.string(),
  offerNet: z.number().int().nullable(),
  currency: z.string().length(3),
  visitAt: z.coerce.date().nullable(),
  expiresAt: z.coerce.date().nullable(),
  qrToken: z.string().nullable(),
  couponCode: z.string().nullable(),
  trackingCode: z.string().nullable(),
  clicks: z.number().int(),
  campaignId: z.string().uuid(),
  campaignName: z.string(),
  campaignStatus: z.string(),
  startsOn: z.string(),
  endsOn: z.string(),
  brandName: z.string(),
  brandIndustry: z.string().nullable(),
  brandIndustryLabel: z.string().nullable(),
  branchId: z.string().uuid().nullable(),
  /** The branch's country and city, so the app writes a visit on the branch's own clock and says whose. */
  branchCountry: z.string().nullable(),
  branchCity: z.string().nullable(),
  // Display only: the visit date has passed and nothing was submitted. No state, no field.
  late: z.boolean(),
});

/**
 * The five chips the rating screen draws. The server owns the list: a second client reads it from
 * here instead of keeping its own copy, and a stored tag is always one of these codes.
 */
const ORG_RATING_TAGS = [
  { code: 'PUNCTUAL', label: 'التزام بالمواعيد' },
  { code: 'SMOOTH_CONTACT', label: 'تواصل سلس' },
  { code: 'CLEAR_BRIEF', label: 'وضوح البريف' },
  { code: 'GREAT_WELCOME', label: 'استقبال مميز' },
  { code: 'FAST_PAYMENT', label: 'سرعة الدفع' },
] as const;

const orgRatingSummarySchema = z.object({
  // Null, never zero, until somebody rates: an unrated organization has no average.
  average: z.number().nullable(),
  count: z.number().int(),
  paymentCommitmentPct: z.number().nullable(),
  completedCampaigns: z.number().int(),
});

/**
 * One window the branch opens for visits, as the app lays it out.
 *
 * A list rather than a sentence: the day name is Arabic and the app knows how to print it, so the
 * server sends the day number and the two clock times and leaves the wording to the screen. Days
 * with no window are absent, and an empty list is the branch having no hours to show.
 */
const orgBranchHourSchema = z.object({ day: z.number().int(), from: z.string(), to: z.string() });

const orgBranchSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  address: z.string().nullable(),
  hours: z.array(orgBranchHourSchema),
  isCampaignBranch: z.boolean(),
});

const orgReviewSchema = z.object({
  authorName: z.string().nullable(),
  rating: z.number().int().nullable(),
  campaignTitle: z.string().nullable(),
  whenLabel: z.string().nullable(),
  text: z.string().nullable(),
});

/** GET /v1/influencer/invitations/:id/organization */
const organizationProfileSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  verified: z.boolean(),
  sectorLabel: z.string().nullable(),
  city: z.string().nullable(),
  country: z.string().nullable(),
  about: z.string().nullable(),
  rating: orgRatingSummarySchema,
  registry: z.object({ status: z.string(), label: z.string().nullable() }).nullable(),
  website: z.string().nullable(),
  accounts: z.array(z.object({ platform: z.string(), handle: z.string() })),
  branches: z.array(orgBranchSchema),
  reviews: z.object({ count: z.number().int(), items: z.array(orgReviewSchema) }),
});

const storedOrgRatingSchema = z.object({
  id: z.string().uuid(),
  overall: z.number().int(),
  clarity: z.number().int(),
  welcome: z.number().int(),
  reviewSpeed: z.number().int(),
  tags: z.array(z.string()),
  comment: z.string().nullable(),
  showName: z.boolean(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

const orgRatingTagSchema = z.object({ code: z.string(), label: z.string() });

/** GET /v1/influencer/invitations/:id/org-rating */
const orgRatingContextSchema = z.object({
  canRate: z.boolean(),
  reason: z.string().nullable(),
  campaign: z
    .object({ organizationName: z.string().nullable(), title: z.string().nullable(), completedOn: z.string().nullable() })
    .nullable(),
  tags: z.array(orgRatingTagSchema),
  // Her own rating, or null when she has not rated. The POST corrects the row it finds, so without this
  // the screen would silently overwrite a rating it never showed her.
  mine: storedOrgRatingSchema.nullable(),
});

/** What the rating screen sends. A tag outside the server's list is refused, not stored. */
const orgRatingBodySchema = z.object({
  overall: z.number().int().min(1).max(5),
  clarity: z.number().int().min(1).max(5),
  welcome: z.number().int().min(1).max(5),
  reviewSpeed: z.number().int().min(1).max(5),
  tags: z.array(z.enum(ORG_RATING_TAGS.map((t) => t.code))).max(ORG_RATING_TAGS.length).default([]),
  comment: z.string().trim().max(300).nullable().default(null),
  showName: z.boolean().default(true),
});


const workingHourSchema = z.object({
  kind: z.string(),
  dayOfWeek: z.number().int(),
  isClosed: z.boolean(),
  opensAt: z.string().nullable(),
  closesAt: z.string().nullable(),
});

/** The offer/visit screen: brand, branch with its hours, and a scannable visit code. */
const offerDetailSchema = offerRowSchema.omit({ qrToken: true }).extend({
  campaignBrief: z.string().nullable(),
  branchName: z.string().nullable(),
  branchAddress: z.string().nullable(),
  branchCity: z.string().nullable(),
  branchLatitude: z.union([z.string(), z.number()]).nullable(),
  branchLongitude: z.union([z.string(), z.number()]).nullable(),
  branch: z
    .object({
      id: z.string().uuid(),
      name: z.string().nullable(),
      address: z.string().nullable(),
      city: z.string().nullable(),
      branchCountry: z.string().nullable(),
      latitude: z.union([z.string(), z.number()]).nullable(),
      longitude: z.union([z.string(), z.number()]).nullable(),
      // A closed branch keeps its history but must not offer visit slots.
      isActive: z.boolean(),
    })
    .nullable(),
  /** Opening hours only: the influencer's visit times come from visitWindows, which carry capacity. */
  hours: z.object({ opening: z.array(workingHourSchema) }),
  /**
   * The branch's visit windows, and how many places are left in each of them for the branch's next
   * week. A slot the picker offers has to be one the booking rule accepts, so the picker reads
   * these rather than the visit hours.
   */
  visitWindows: z.array(
    z.object({ id: z.string().uuid(), dayOfWeek: z.number().int(), startsAt: z.string(), endsAt: z.string(), maxVisitors: z.number().int() }),
  ),
  visitAvailability: z.array(
    z.object({
      date: z.string(),
      dayOfWeek: z.number().int(),
      startsAt: z.string(),
      endsAt: z.string(),
      remaining: z.number().int(),
    }),
  ),
  qrPng: z.string().nullable(),
});

/** The invitation row as the state machine returns it. */
const invitationStateSchema = z.object({
  id: z.string().uuid(),
  campaignId: z.string().uuid(),
  influencerId: z.string().uuid(),
  branchId: z.string().uuid().nullable(),
  status: z.string(),
  executionStatus: z.string(),
  offerNet: z.number().int().nullable(),
  visitAt: z.coerce.date().nullable(),
  qrToken: z.string().nullable(),
  checkedInAt: z.coerce.date().nullable(),
  trackingCode: z.string().nullable(),
  clicks: z.number().int(),
  expiresAt: z.coerce.date().nullable(),
  couponCode: z.string().nullable(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

/**
 * A pending invitation past its campaign's last day is EXPIRED, computed on read.
 *
 * The accept path refuses it on the same clock, and a list that kept saying PENDING would be the screen
 * disagreeing with the server about one row - the class of lie that makes a person stop trusting the other
 * numbers on the page. The sweep still writes the state; this only stops the gap between the deadline
 * passing and the sweep running from being visible.
 */
function effectiveStatus<T extends { status: string; invitationDeadline?: string | null }>(rows: T[]): T[] {
  const today = new Date().toISOString().slice(0, 10);
  return rows.map((row) =>
    row.status === 'PENDING' && row.invitationDeadline && row.invitationDeadline < today ? { ...row, status: 'EXPIRED' } : row,
  );
}


@ApiTags('influencer')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('INFLUENCER')
@Controller('v1/influencer/invitations')
export class InfluencerInvitationsController {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly influencers: InfluencersService,
    private readonly campaigns: CampaignsService,
    private readonly settings: SettingsService,
  ) {}

  /**
   * The sector a brand picked is stored as a Latin code. The app shows what a person reads, so the
   * label comes from the same admin-editable list the brand portal uses, not a second copy here.
   */
  private async withIndustryLabel<T extends { brandIndustry: string | null }>(rows: T[]) {
    const industries = await this.settings.get('industries');
    return rows.map((row) => ({ ...row, brandIndustryLabel: industries.find((i) => i.code === row.brandIndustry)?.labelAr ?? null }));
  }

  @ZodApi({ summary: 'Invitations sent to the signed-in influencer', response: { schema: offerRowSchema, isArray: true } })
  @Get()
  async list(@Req() req: any) {
    const me = await this.influencers.requireByUserId(req.user.id);
    const rows = await this.db
      .select({
        id: schema.invitations.id,
        status: schema.invitations.status,
        executionStatus: schema.invitations.executionStatus,
        offerNet: schema.invitations.offerNet,
        currency: schema.campaigns.currency,
        visitAt: schema.invitations.visitAt,
        expiresAt: schema.invitations.expiresAt,
        qrToken: schema.invitations.qrToken,
        couponCode: schema.invitations.couponCode,
        // The execution space shows the tracking link, so the list has to carry its code.
        trackingCode: schema.invitations.trackingCode,
        clicks: schema.invitations.clicks,
        campaignId: schema.campaigns.id,
        campaignName: schema.campaigns.name,
        brandName: schema.brands.name,
        brandIndustry: schema.brands.industry,
        campaignStatus: schema.campaigns.status,
        startsOn: schema.campaigns.startsOn,
        endsOn: schema.campaigns.endsOn,
        // The campaign's last day for accepting an invitation, so the list can say EXPIRED on the day it
        // happens rather than on the day the sweep next runs.
        invitationDeadline: schema.campaigns.invitationDeadline,
        branchId: schema.invitations.branchId,
        branchCountry: schema.branches.countryCode,
        branchCity: schema.branches.city,
      })
      .from(schema.invitations)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .innerJoin(schema.brands, eq(schema.brands.id, schema.campaigns.brandId))
      .leftJoin(schema.branches, eq(schema.branches.id, schema.invitations.branchId))
      .where(and(eq(schema.invitations.influencerId, me.id), notInArray(schema.campaigns.status, [...NOT_LIVE_CAMPAIGN_STATES])))
      .orderBy(desc(schema.invitations.createdAt));
    const labelled = await this.withIndustryLabel(effectiveStatus(rows));
    return withLate(labelled, (await this.settings.get('visits')).noShowGraceHours);
  }

  /**
   * One invitation with everything the app's offer/visit screen shows: the brand, the branch with
   * its opening and visit hours, and a scannable QR for the visit code.
   */
  @ZodApi({ summary: 'One invitation with its branch, hours and visit QR code', response: offerDetailSchema })
  @Get(':id')
  async detail(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    const me = await this.influencers.requireByUserId(req.user.id);
    const [row] = await this.db
      .select({
        id: schema.invitations.id,
        status: schema.invitations.status,
        executionStatus: schema.invitations.executionStatus,
        offerNet: schema.invitations.offerNet,
        currency: schema.campaigns.currency,
        visitAt: schema.invitations.visitAt,
        expiresAt: schema.invitations.expiresAt,
        qrToken: schema.invitations.qrToken,
        couponCode: schema.invitations.couponCode,
        trackingCode: schema.invitations.trackingCode,
        clicks: schema.invitations.clicks,
        campaignId: schema.campaigns.id,
        campaignName: schema.campaigns.name,
        campaignBrief: schema.campaigns.brief,
        campaignStatus: schema.campaigns.status,
        startsOn: schema.campaigns.startsOn,
        endsOn: schema.campaigns.endsOn,
        // Same clock as the list: one invitation opened from a list that says EXPIRED must not read PENDING.
        invitationDeadline: schema.campaigns.invitationDeadline,
        brandName: schema.brands.name,
        brandIndustry: schema.brands.industry,
        branchId: schema.branches.id,
        branchName: schema.branches.name,
        branchAddress: schema.branches.address,
        branchCity: schema.branches.city,
        branchLatitude: schema.branches.latitude,
        branchLongitude: schema.branches.longitude,
        branchIsActive: schema.branches.isActive,
        branchCountry: schema.branches.countryCode,
      })
      .from(schema.invitations)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .innerJoin(schema.brands, eq(schema.brands.id, schema.campaigns.brandId))
      .leftJoin(schema.branches, eq(schema.branches.id, schema.invitations.branchId))
      .where(and(eq(schema.invitations.id, id), eq(schema.invitations.influencerId, me.id)));
    if (!row) throw new NotFoundException('Invitation not found');

    const hours = row.branchId
      ? await this.db
          .select({
            kind: schema.branchWorkingHours.kind,
            dayOfWeek: schema.branchWorkingHours.dayOfWeek,
            isClosed: schema.branchWorkingHours.isClosed,
            opensAt: schema.branchWorkingHours.opensAt,
            closesAt: schema.branchWorkingHours.closesAt,
          })
          .from(schema.branchWorkingHours)
          .where(eq(schema.branchWorkingHours.branchId, row.branchId))
          .orderBy(schema.branchWorkingHours.dayOfWeek)
      : [];

    const windows = row.branchId
      ? await this.db
          .select()
          .from(schema.visitWindows)
          .where(eq(schema.visitWindows.branchId, row.branchId))
          .orderBy(asc(schema.visitWindows.dayOfWeek), asc(schema.visitWindows.startsAt))
      : [];
    // Capacity is counted per window per date, exactly as bookVisit counts it, so the picker never
    // offers a place that is already taken.
    const held = row.branchId
      ? await this.db
          .select({ visitAt: schema.invitations.visitAt })
          .from(schema.invitations)
          .where(
            and(
              eq(schema.invitations.branchId, row.branchId),
              inArray(schema.invitations.status, ['VISIT_BOOKED', 'CHECKED_IN', 'CONTENT_SUBMITTED', 'PUBLISHED', 'COMPLETED']),
            ),
          )
      : [];
    const visitAvailability: { date: string; dayOfWeek: number; startsAt: string; endsAt: string; remaining: number }[] = [];
    if (row.branchId && windows.length) {
      // Today is a real day to visit, so the picker offers it: a brand inviting somebody at 10am for
      // a 4pm visit is the ordinary case, and a window that opens in an hour is bookable. Inside
      // today only the windows that have not started yet are offered, because a slot that already
      // began is not a slot a person can plan a visit in.
      const now = zonedVisitSlot(row.branchCountry, new Date());
      for (let offset = 0; offset <= 7; offset += 1) {
        const day = offset === 0 ? now : zonedVisitSlot(row.branchCountry, new Date(Date.now() + offset * 86_400_000));
        for (const window of windows.filter((w) => w.dayOfWeek === day.dayOfWeek)) {
          if (offset === 0 && asHHMM(window.startsAt) <= now.hhmm) continue;
          const taken = held.filter((other) => {
            if (!other.visitAt) return false;
            const slot = zonedVisitSlot(row.branchCountry, new Date(other.visitAt));
            return slot.dateKey === day.dateKey && asHHMM(window.startsAt) <= slot.hhmm && slot.hhmm < asHHMM(window.endsAt);
          }).length;
          visitAvailability.push({
            date: day.dateKey,
            dayOfWeek: window.dayOfWeek,
            startsAt: asHHMM(window.startsAt),
            endsAt: asHHMM(window.endsAt),
            remaining: Math.max(0, window.maxVisitors - taken),
          });
        }
      }
    }

    const { qrToken, ...rest } = row;
    // The same clock as the list, applied to the one row: an invitation opened from a list that says EXPIRED
    // must not read PENDING on its own page.
    const [labelled] = await this.withIndustryLabel(effectiveStatus([rest]));
    const [late] = withLate([labelled], (await this.settings.get('visits')).noShowGraceHours);
    return {
      ...late,
      branch: row.branchId
        ? {
            id: row.branchId,
            name: row.branchName,
            address: row.branchAddress,
            city: row.branchCity,
            branchCountry: row.branchCountry,
            latitude: row.branchLatitude,
            longitude: row.branchLongitude,
            isActive: row.branchIsActive ?? true,
          }
        : null,
      // The influencer's visit times are the branch's visit windows, which also carry capacity; the
      // VISIT working hours are the branch's own record and no longer reach the app.
      hours: { opening: hours.filter((h) => h.kind === 'OPENING') },
      visitWindows: windows.map((w) => ({
        id: w.id,
        dayOfWeek: w.dayOfWeek,
        startsAt: asHHMM(w.startsAt),
        endsAt: asHHMM(w.endsAt),
        maxVisitors: w.maxVisitors,
      })),
      visitAvailability,
      // The visit code is scanned at the branch; the string stays available as a fallback.
      qrPng: qrToken ? await QRCode.toDataURL(qrToken, { margin: 1, width: 512, errorCorrectionLevel: 'M' }) : null,
    };
  }

  @ZodApi({ summary: 'Accept an invitation', response: invitationStateSchema })
  @Post(':id/accept')
  async accept(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    const me = await this.influencers.requireByUserId(req.user.id);
    const owned = await this.owned(me.id, id);
    // The campaign carries the offer, so accepting it settles the price and completes the agreement.
    // A counter-offer is a separate move that goes to PRICED and waits for the brand. A campaign that
    // is not running refuses the acceptance with 409: she must not agree to a visit nobody will pay for.
    // Accepting is what opens the thread between her and the brand, and she is the one opening it.
    return this.campaigns.acceptInvitation(owned.id, req.user.id);
  }

  @ZodApi({
    summary: 'Ask for a different price than the campaign offer',
    body: z.object({ net: z.number().int().positive() }),
    response: invitationStateSchema,
  })
  @Post(':id/propose-price')
  async proposePrice(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(z.object({ net: z.number().int().positive() }))) body: any) {
    const me = await this.influencers.requireByUserId(req.user.id);
    const owned = await this.owned(me.id, id);
    return this.campaigns.proposePrice(owned.id, body.net, req.user.id);
  }

  @ZodApi({ summary: 'Decline an invitation', response: invitationStateSchema })
  @Post(':id/decline')
  async decline(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    const me = await this.influencers.requireByUserId(req.user.id);
    const owned = await this.owned(me.id, id);
    return this.campaigns.setInvitationStatus(owned.id, 'DECLINED', req.user.id);
  }

  @ZodApi({
    summary: 'Book the branch visit; issues the visit code, coupon and tracking link',
    body: z.object({ visitAt: z.string().datetime() }),
    response: invitationStateSchema,
  })
  @Post(':id/book-visit')
  async book(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(z.object({ visitAt: z.string().datetime() }))) body: any) {
    const me = await this.influencers.requireByUserId(req.user.id);
    const owned = await this.owned(me.id, id);
    return this.campaigns.bookVisit(owned.id, new Date(body.visitAt), req.user.id);
  }

  /**
   * The invitation, its campaign and the organization behind the brand, in one read. Both
   * organization screens need this join, and both answer 404 for an invitation that is not hers: a
   * 403 would confirm that somebody else's invitation exists.
   */
  private async ownedOrganization(influencerId: string, invitationId: string) {
    const [row] = await this.db
      .select({
        invitationId: schema.invitations.id,
        branchId: schema.invitations.branchId,
        campaignId: schema.campaigns.id,
        campaignName: schema.campaigns.name,
        campaignStatus: schema.campaigns.status,
        campaignEndsOn: schema.campaigns.endsOn,
        brandId: schema.brands.id,
        brandIndustry: schema.brands.industry,
        organizationId: schema.organizations.id,
        organizationName: schema.organizations.name,
        // The register number the console records on the organization. Read raw because the column
        // arrived in migration 0050 and the drizzle table has not been widened for it.
        commercialRegister: sql<string | null>`organizations.commercial_register`,
        about: sql<string | null>`organizations.about`,
        website: sql<string | null>`organizations.website`,
        isVerified: sql<boolean>`organizations.is_verified`,
      })
      .from(schema.invitations)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .innerJoin(schema.brands, eq(schema.brands.id, schema.campaigns.brandId))
      .innerJoin(schema.organizations, eq(schema.organizations.id, schema.brands.organizationId))
      .where(and(eq(schema.invitations.id, invitationId), eq(schema.invitations.influencerId, influencerId)))
      .limit(1);
    if (!row) throw new NotFoundException('Invitation not found');
    return row;
  }

  /**
   * The organization screen. Everything here is read from what the platform actually holds: the
   * sector from the admin-editable industry list, the branches from the brand, the rating from what
   * other influencers said. The fields the platform does not collect (about, website, registry,
   * accounts) go out null, and the app writes "غير متاح" instead of a zero or an invented figure.
   */
  @ZodApi({ summary: 'The organization behind the campaign, for the invited influencer', response: organizationProfileSchema })
  @Get(':id/organization')
  async organization(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    const me = await this.influencers.requireByUserId(req.user.id);
    const owned = await this.ownedOrganization(me.id, id);
    const industries = await this.settings.get('industries');

    const [allBranches, ratings, reviewRows, reviewCount, completedCampaigns, accounts] = await Promise.all([
      this.db
        .select({
          id: schema.branches.id,
          name: schema.branches.name,
          address: schema.branches.address,
          city: schema.branches.city,
          countryCode: schema.branches.countryCode,
          isActive: schema.branches.isActive,
        })
        .from(schema.branches)
        .where(eq(schema.branches.brandId, owned.brandId))
        .orderBy(asc(schema.branches.createdAt)),
      this.db
        .select({
          average: sql<number | null>`avg(${schema.organizationRatings.overall})`,
          count: sql<number>`count(*)::int`,
        })
        .from(schema.organizationRatings)
        .where(eq(schema.organizationRatings.organizationId, owned.organizationId)),
      this.db
        .select({
          rating: schema.organizationRatings.overall,
          comment: schema.organizationRatings.comment,
          showName: schema.organizationRatings.showName,
          createdAt: schema.organizationRatings.createdAt,
          authorName: schema.influencers.displayName,
          campaignTitle: schema.campaigns.name,
        })
        .from(schema.organizationRatings)
        .innerJoin(schema.influencers, eq(schema.influencers.id, schema.organizationRatings.influencerId))
        .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.organizationRatings.campaignId))
        .where(and(eq(schema.organizationRatings.organizationId, owned.organizationId), isNotNull(schema.organizationRatings.comment)))
        .orderBy(desc(schema.organizationRatings.createdAt))
        .limit(20),
      this.db
        .select({ count: sql<number>`count(*)::int` })
        .from(schema.organizationRatings)
        .where(and(eq(schema.organizationRatings.organizationId, owned.organizationId), isNotNull(schema.organizationRatings.comment))),
      this.db
        .select({ count: sql<number>`count(*)::int` })
        .from(schema.campaigns)
        .where(and(eq(schema.campaigns.brandId, owned.brandId), eq(schema.campaigns.status, 'COMPLETED'))),
      // The organization's own handles, not the influencer's and not a branch's.
      this.db
        .select({ platform: schema.organizationAccounts.platform, handle: schema.organizationAccounts.handle })
        .from(schema.organizationAccounts)
        .where(eq(schema.organizationAccounts.organizationId, owned.organizationId))
        .orderBy(asc(schema.organizationAccounts.platform), asc(schema.organizationAccounts.handle)),
    ]);

    // The hours are the branch's own visit windows, in the branch's local clock: the times are stored as
    // wall-clock times there, so nothing is converted and nothing is joined into a sentence.
    const branchIds = allBranches.map((b) => b.id);
    const windows = branchIds.length
      ? await this.db
          .select({
            branchId: schema.visitWindows.branchId,
            day: schema.visitWindows.dayOfWeek,
            from: schema.visitWindows.startsAt,
            to: schema.visitWindows.endsAt,
          })
          .from(schema.visitWindows)
          .where(inArray(schema.visitWindows.branchId, branchIds))
          .orderBy(asc(schema.visitWindows.dayOfWeek), asc(schema.visitWindows.startsAt))
      : [];
    const hoursFor = (branchId: string) =>
      windows.filter((w) => w.branchId === branchId).map((w) => ({ day: w.day, from: asHHMM(w.from), to: asHHMM(w.to) }));

    // The campaign's own branch decides the place line; without one, the brand's default branch does.
    const campaignBranch = allBranches.find((b) => b.id === owned.branchId) ?? null;
    const average = ratings[0]?.average;

    return {
      id: owned.organizationId,
      name: owned.organizationName,
      // A badge only when a person set it in the console. Nothing infers it from a campaign, a payment
      // or a rating, and the row keeps who set it and when.
      verified: Boolean(owned.isVerified),
      sectorLabel: industries.find((i) => i.code === owned.brandIndustry)?.labelAr ?? null,
      city: campaignBranch?.city ?? null,
      country: campaignBranch?.countryCode ?? null,
      about: owned.about,
      // The organization's own site, as the console stored it. Null means the client gave none, and the
      // screen says so; nothing here builds a URL out of a name.
      website: owned.website,
      rating: {
        average: average === null || average === undefined ? null : Math.round(Number(average) * 10) / 10,
        count: Number(ratings[0]?.count ?? 0),
        // The platform records no payment commitment, so the screen is told it is not available.
        paymentCommitmentPct: null,
        // Campaigns of this brand whose own status is COMPLETED: finished work, from the brand's side. The
        // influencer's own card counts the other measure, her invitations that reached COMPLETED, so the two
        // numbers answer different questions and are never added or compared.
        completedCampaigns: Number(completedCampaigns[0]?.count ?? 0),
      },
      // The console records the register number on the organization, so the screen can print it the
      // day somebody types it instead of saying "not available" over a field the platform holds.
      registry: owned.commercialRegister ? { status: 'RECORDED', label: owned.commercialRegister } : null,
      // Where the organization itself publishes. Empty is none recorded, not an error.
      accounts: accounts.map((a) => ({ platform: a.platform, handle: a.handle })),
      branches: allBranches
        .filter((b) => b.isActive)
        .map((b) => ({
          id: b.id,
          name: b.name,
          address: b.address,
          hours: hoursFor(b.id),
          isCampaignBranch: b.id === owned.branchId,
        })),
      reviews: {
        count: Number(reviewCount[0]?.count ?? 0),
        items: reviewRows.map((row) => ({
          authorName: row.showName ? row.authorName : null,
          rating: row.rating,
          campaignTitle: row.campaignTitle,
          whenLabel: null,
          text: row.comment,
        })),
      },
    };
  }

  /**
   * The rating screen. Rating opens once the campaign is completed: before that there is nothing to
   * judge, and the screen is told why in a sentence it can print rather than a wire code.
   */
  @ZodApi({ summary: 'Whether the invited influencer can rate this organization', response: orgRatingContextSchema })
  @Get(':id/org-rating')
  async orgRating(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    const me = await this.influencers.requireByUserId(req.user.id);
    const owned = await this.ownedOrganization(me.id, id);
    const completed = owned.campaignStatus === 'COMPLETED';
    const [mine] = await this.db
      .select({
        id: schema.organizationRatings.id,
        overall: schema.organizationRatings.overall,
        clarity: schema.organizationRatings.clarity,
        welcome: schema.organizationRatings.welcome,
        reviewSpeed: schema.organizationRatings.reviewSpeed,
        tags: schema.organizationRatings.tags,
        comment: schema.organizationRatings.comment,
        showName: schema.organizationRatings.showName,
        createdAt: schema.organizationRatings.createdAt,
        updatedAt: schema.organizationRatings.updatedAt,
      })
      .from(schema.organizationRatings)
      .where(
        and(
          eq(schema.organizationRatings.organizationId, owned.organizationId),
          eq(schema.organizationRatings.campaignId, owned.campaignId),
          eq(schema.organizationRatings.influencerId, me.id),
        ),
      )
      .limit(1);
    return {
      canRate: completed,
      reason: completed ? null : 'التقييم متاح بعد إكمال الحملة',
      campaign: {
        organizationName: owned.organizationName,
        title: owned.campaignName,
        completedOn: completed ? owned.campaignEndsOn : null,
      },
      tags: ORG_RATING_TAGS.map((tag) => ({ code: tag.code, label: tag.label })),
      mine: mine ?? null,
    };
  }

  /** One rating per campaign, corrected rather than stacked: the unique triple carries that rule. */
  @ZodApi({ summary: 'Rate the organization behind a completed campaign', body: orgRatingBodySchema, response: storedOrgRatingSchema })
  @Post(':id/org-rating')
  async rateOrganization(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(orgRatingBodySchema)) body: any,
  ) {
    const me = await this.influencers.requireByUserId(req.user.id);
    const owned = await this.ownedOrganization(me.id, id);
    if (owned.campaignStatus !== 'COMPLETED') throw new ConflictException('التقييم متاح بعد إكمال الحملة');

    const [row] = await this.db
      .insert(schema.organizationRatings)
      .values({
        organizationId: owned.organizationId,
        campaignId: owned.campaignId,
        influencerId: me.id,
        overall: body.overall,
        clarity: body.clarity,
        welcome: body.welcome,
        reviewSpeed: body.reviewSpeed,
        tags: body.tags,
        comment: body.comment,
        showName: body.showName,
      })
      .onConflictDoUpdate({
        target: [schema.organizationRatings.organizationId, schema.organizationRatings.campaignId, schema.organizationRatings.influencerId],
        set: {
          overall: body.overall,
          clarity: body.clarity,
          welcome: body.welcome,
          reviewSpeed: body.reviewSpeed,
          tags: body.tags,
          comment: body.comment,
          showName: body.showName,
          updatedAt: new Date(),
        },
      })
      .returning();
    return row;
  }

  private async owned(influencerId: string, invitationId: string) {
    const [row] = await this.db
      .select({ id: schema.invitations.id })
      .from(schema.invitations)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(
        and(
          eq(schema.invitations.id, invitationId),
          eq(schema.invitations.influencerId, influencerId),
          // Every action behind this goes through here, so an invitation on a campaign that never
          // went live is not found at all: nothing to accept, price, decline or book.
          notInArray(schema.campaigns.status, [...NOT_LIVE_CAMPAIGN_STATES]),
        ),
      );
    if (!row) throw new NotFoundException('Invitation not found');
    return row;
  }
}
