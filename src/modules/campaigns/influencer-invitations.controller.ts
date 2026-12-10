import { Body, Controller, Get, Inject, NotFoundException, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import QRCode from 'qrcode';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { and, asc, desc, eq, inArray, notInArray } from 'drizzle-orm';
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
  expiresAt: z.coerce.date().nullable(),
  couponCode: z.string().nullable(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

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
        campaignId: schema.campaigns.id,
        campaignName: schema.campaigns.name,
        brandName: schema.brands.name,
        brandIndustry: schema.brands.industry,
        campaignStatus: schema.campaigns.status,
        startsOn: schema.campaigns.startsOn,
        endsOn: schema.campaigns.endsOn,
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
    const labelled = await this.withIndustryLabel(rows);
    return withLate(labelled);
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
        campaignId: schema.campaigns.id,
        campaignName: schema.campaigns.name,
        campaignBrief: schema.campaigns.brief,
        campaignStatus: schema.campaigns.status,
        startsOn: schema.campaigns.startsOn,
        endsOn: schema.campaigns.endsOn,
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
    const [labelled] = await this.withIndustryLabel([rest]);
    const [late] = withLate([labelled]);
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
    return this.campaigns.acceptInvitation(owned.id);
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
    return this.campaigns.proposePrice(owned.id, body.net);
  }

  @ZodApi({ summary: 'Decline an invitation', response: invitationStateSchema })
  @Post(':id/decline')
  async decline(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    const me = await this.influencers.requireByUserId(req.user.id);
    const owned = await this.owned(me.id, id);
    return this.campaigns.setInvitationStatus(owned.id, 'DECLINED');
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
    return this.campaigns.bookVisit(owned.id, new Date(body.visitAt));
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
