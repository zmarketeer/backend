import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { InfluencerInvitationsService, ORG_RATING_TAGS } from './influencer-invitations.service.js';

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
  /**
   * What the campaign asks her for, per platform and per format, with how many of each: a Reel is one row with a
   * quantity of 1, three Stories another with 3. Null - never an empty list - when the invitation records no ask,
   * which is what every invitation sent before the campaign carried deliverables did; an empty array would say the
   * campaign asked for nothing, and a campaign that asks for nothing does not exist.
   */
  deliverables: z
    .array(
      z.object({
        key: z.string(),
        platform: z.string(),
        format: z.string(),
        quantity: z.number().int(),
      }),
    )
    .nullable(),
  campaignId: z.string().uuid(),
  campaignName: z.string(),
  campaignStatus: z.string(),
  startsOn: z.string(),
  endsOn: z.string(),
  brandName: z.string(),
  brandIndustry: z.string().nullable(),
  brandIndustryLabel: z.string().nullable(),
  branchId: z.string().uuid().nullable(),
  branchCountry: z.string().nullable(),
  branchCity: z.string().nullable(),
  late: z.boolean(),
  /**
   * CASH, GIFT or VOUCHER, so the screen knows before its first render whether a price exists to ask for and, on a
   * voucher campaign, that there are terms to draw. Never derived from a null offer: an in-kind campaign and a cash
   * campaign with no offer are both null there, and the two states call for different screens.
   *
   * VOUCHER is its own kind rather than a second spelling of GIFT. It was missing here while the campaign form already
   * wrote it, so a voucher invitation failed this shape and the influencer app was never told what she was offered.
   */
  compensationKind: z.enum(['CASH', 'GIFT', 'VOUCHER']),
  /** Whether the invitation's own expiry has passed - the clock the accept path refuses with INVITATION_EXPIRED. */
  closedByExpiry: z.boolean(),
  /** Which clock closed it, when one has: the row's expiry or the campaign's deadline day. Null while it is open. */
  closedReason: z.enum(['expiry', 'deadline']).nullable(),
});

const orgRatingSummarySchema = z.object({
  average: z.number().nullable(),
  count: z.number().int(),
  paymentCommitmentPct: z.number().nullable(),
  completedCampaigns: z.number().int(),
});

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

const orgRatingContextSchema = z.object({
  canRate: z.boolean(),
  reason: z.string().nullable(),
  campaign: z
    .object({ organizationName: z.string().nullable(), title: z.string().nullable(), completedOn: z.string().nullable() })
    .nullable(),
  tags: z.array(orgRatingTagSchema),
  mine: storedOrgRatingSchema.nullable(),
});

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

// The detail carries every field the list row carries, including the QR token, and adds the screen's own.
// The token is not a secret from the influencer: she is the one it is for, the list already shows it to her,
// and it is the fallback printed beside the barcode when a QR will not scan. A detail that is a subset of its
// own list row is how a blank line gets drawn on the screen that matters most.
const offerDetailSchema = offerRowSchema.extend({
  /**
   * The voucher's terms on the screen where she decides, null on a cash or gift campaign.
   *
   * Detail only: the list card names the kind and nothing else, and three more strings on every row would be weight
   * the card does not draw. The value is in the campaign's own currency, which the payload already carries.
   */
  voucher: z
    .object({
      name: z.string().nullable(),
      description: z.string().nullable(),
      value: z.number().int().nullable(),
    })
    .nullable(),
  campaignBrief: z.string().nullable(),
  /** What she must post. Plain text, beside the deliverable it governs, because that is where she decides. */
  campaignInstructions: z.string().nullable(),
  /** Stored without the # and @; the screen adds the sigil when it draws them. */
  hashtags: z.array(z.string()),
  mentions: z.array(z.string()),
  branchName: z.string().nullable(),
  branchAddress: z.string().nullable(),
  branchCity: z.string().nullable(),
  /** Null until the offer is agreed and a visit is booked - see the gate in the service. */
  branchPhone: z.string().nullable(),
  branchLatitude: z.union([z.string(), z.number()]).nullable(),
  branchLongitude: z.union([z.string(), z.number()]).nullable(),
  branch: z
    .object({
      id: z.string().uuid(),
      name: z.string().nullable(),
      address: z.string().nullable(),
      city: z.string().nullable(),
      /** Null until the offer is agreed and a visit is booked. */
      phone: z.string().nullable(),
      branchCountry: z.string().nullable(),
      latitude: z.union([z.string(), z.number()]).nullable(),
      longitude: z.union([z.string(), z.number()]).nullable(),
      isActive: z.boolean(),
    })
    .nullable(),
  hours: z.object({ opening: z.array(workingHourSchema) }),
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

@ApiTags('influencer')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('INFLUENCER')
@Controller('v1/influencer/invitations')
export class InfluencerInvitationsController {
  constructor(private readonly invitations: InfluencerInvitationsService) {}

  @ZodApi({ summary: 'Invitations sent to the signed-in influencer', response: { schema: offerRowSchema, isArray: true } })
  @Get()
  list(@Req() req: any) {
    return this.invitations.list(req.user.id);
  }

  @ZodApi({ summary: 'One invitation with its branch, hours and visit QR code', response: offerDetailSchema })
  @Get(':id')
  detail(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.invitations.detail(req.user.id, id);
  }

  @ZodApi({ summary: 'Accept an invitation', response: invitationStateSchema })
  @Post(':id/accept')
  accept(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.invitations.accept(req.user.id, id);
  }

  @ZodApi({
    summary: 'Ask for a different price than the campaign offer',
    body: z.object({ net: z.number().int().positive() }),
    response: invitationStateSchema,
  })
  @Post(':id/propose-price')
  proposePrice(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(z.object({ net: z.number().int().positive() }))) body: any) {
    return this.invitations.proposePrice(req.user.id, id, body.net);
  }

  @ZodApi({ summary: 'Decline an invitation', response: invitationStateSchema })
  @Post(':id/decline')
  decline(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.invitations.decline(req.user.id, id);
  }

  @ZodApi({
    summary: 'Book the branch visit; issues the visit code, coupon and tracking link',
    body: z.object({ visitAt: z.string().datetime() }),
    response: invitationStateSchema,
  })
  @Post(':id/book-visit')
  book(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(z.object({ visitAt: z.string().datetime() }))) body: any) {
    return this.invitations.book(req.user.id, id, new Date(body.visitAt));
  }

  @ZodApi({ summary: 'The organization behind the campaign, for the invited influencer', response: organizationProfileSchema })
  @Get(':id/organization')
  organization(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.invitations.organization(req.user.id, id);
  }

  @ZodApi({ summary: 'Whether the invited influencer can rate this organization', response: orgRatingContextSchema })
  @Get(':id/org-rating')
  orgRating(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.invitations.orgRating(req.user.id, id);
  }

  @ZodApi({ summary: 'Rate the organization behind a completed campaign', body: orgRatingBodySchema, response: storedOrgRatingSchema })
  @Post(':id/org-rating')
  rateOrganization(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(orgRatingBodySchema)) body: any,
  ) {
    return this.invitations.rateOrganization(req.user.id, id, body);
  }
}
