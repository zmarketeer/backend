import { Body, Controller, Get, Inject, NotFoundException, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import QRCode from 'qrcode';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { endOfDayInZone } from '../../common/local-day.js';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { DB, schema, type Db } from '../../db/db.js';
import { InfluencersService } from '../influencers/influencers.service.js';
import { SettingsService } from '../platform/settings.service.js';
import { CampaignsService } from './campaigns.service.js';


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
      latitude: z.union([z.string(), z.number()]).nullable(),
      longitude: z.union([z.string(), z.number()]).nullable(),
      // A closed branch keeps its history but must not offer visit slots.
      isActive: z.boolean(),
    })
    .nullable(),
  hours: z.object({ opening: z.array(workingHourSchema), visit: z.array(workingHourSchema) }),
  qrPng: z.string().nullable(),
});

/** The invitation row as the state machine returns it. */
const invitationStateSchema = z.object({
  id: z.string().uuid(),
  campaignId: z.string().uuid(),
  influencerId: z.string().uuid(),
  branchId: z.string().uuid().nullable(),
  status: z.string(),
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

  /**
   * A booked visit whose day has ended, with nothing submitted, reads as late. Day granularity in
   * the branch's own country: a visit at 11:00 is not late at 11:01, it is late once that day is
   * over there. A reading, not a state.
   */
  private withLate<T extends { status: string; visitAt: Date | string | null; countryCode?: string | null }>(rows: T[]) {
    const now = new Date();
    return rows.map(({ countryCode, ...row }) => {
      let late = false;
      if (row.status === 'VISIT_BOOKED' && row.visitAt != null) {
        const visitAt = new Date(row.visitAt);
        try {
          late = endOfDayInZone(countryCode ?? null, 0, visitAt) < now;
        } catch {
          late = visitAt.getTime() + 24 * 3600_000 < now.getTime();
        }
      }
      return { ...row, late };
    });
  }

  @ZodApi({ summary: 'Invitations sent to the signed-in influencer', response: { schema: offerRowSchema, isArray: true } })
  @Get()
  async list(@Req() req: any) {
    const me = await this.influencers.requireByUserId(req.user.id);
    const rows = await this.db
      .select({
        id: schema.invitations.id,
        status: schema.invitations.status,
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
        countryCode: schema.branches.countryCode,
      })
      .from(schema.invitations)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .innerJoin(schema.brands, eq(schema.brands.id, schema.campaigns.brandId))
      .leftJoin(schema.branches, eq(schema.branches.id, schema.invitations.branchId))
      .where(eq(schema.invitations.influencerId, me.id))
      .orderBy(desc(schema.invitations.createdAt));
    const labelled = await this.withIndustryLabel(rows);
    return this.withLate(labelled);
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
        countryCode: schema.branches.countryCode,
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

    const { qrToken, ...rest } = row;
    const [labelled] = await this.withIndustryLabel([rest]);
    const [late] = this.withLate([labelled]);
    return {
      ...late,
      branch: row.branchId
        ? {
            id: row.branchId,
            name: row.branchName,
            address: row.branchAddress,
            city: row.branchCity,
            latitude: row.branchLatitude,
            longitude: row.branchLongitude,
            isActive: row.branchIsActive ?? true,
          }
        : null,
      hours: {
        opening: hours.filter((h) => h.kind === 'OPENING'),
        visit: hours.filter((h) => h.kind === 'VISIT'),
      },
      // The visit code is scanned at the branch; the string stays available as a fallback.
      qrPng: qrToken ? await QRCode.toDataURL(qrToken, { margin: 1, width: 512, errorCorrectionLevel: 'M' }) : null,
    };
  }

  @ZodApi({ summary: 'Accept an invitation', response: invitationStateSchema })
  @Post(':id/accept')
  async accept(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    const me = await this.influencers.requireByUserId(req.user.id);
    const owned = await this.owned(me.id, id);
    return this.campaigns.setInvitationStatus(owned.id, 'ACCEPTED');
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
      .where(and(eq(schema.invitations.id, invitationId), eq(schema.invitations.influencerId, influencerId)));
    if (!row) throw new NotFoundException('Invitation not found');
    return row;
  }
}
