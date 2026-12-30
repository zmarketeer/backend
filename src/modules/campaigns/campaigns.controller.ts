import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { campaignStatus } from '../../db/schema/enums.js';
import { ZodApi } from '../../common/openapi.js';
import { PERMISSIONS } from '../../common/permissions.js';
import { ZodPipe } from '../../common/zod.js';
import { AllowBranchStaff, BrandRoles, BrandWorkspaceGuard, RequirePermission, MARKETING_ROLES, FINANCE_ROLES, MARKETING_AND_FINANCE_ROLES } from '../brands/brand-workspace.guard.js';
import { CampaignsService, campaignSearchSchema, campaignStatusFilter, createCampaignSchema, inviteeSelectionSchema, inviteSchema, updateCampaignSchema } from './campaigns.service.js';
import { CampaignPricingService } from './campaign-pricing.service.js';
import { settlementLedgerSchema } from './settlements.schema.js';
import type { CampaignStatusValue } from './state.js';

/** A window in days, refused outside the range the schemas document rather than silently clamped. */
function parseWindow(raw?: string): number {
  if (raw === undefined || raw === '') return 30;
  const days = Number(raw);
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new BadRequestException('days must be a whole number from 1 to 365');
  return days;
}

// The list is the enum, not a hand-kept copy of it: a status the table allows but the wire refuses is a
// transition nobody can reach, and a copy is how the two drift apart.
const transitionSchema = z.object({ status: z.enum(campaignStatus.enumValues) });

const campaignSchema = z.object({
  id: z.string().uuid(),
  brandId: z.string().uuid(),
  name: z.string(),
  brief: z.string().nullable(),
  /** What she must post, in plain text. Separate from the brief: the brief is why, this is what. */
  contentInstructions: z.string().nullable(),
  /** Stored without the # and @; the sigil is the renderer's job. */
  hashtags: z.array(z.string()),
  mentions: z.array(z.string()),
  budget: z.number(),
  currency: z.string().length(3),
  status: z.string(),
  /** The code the console prints: «CMP-» and a number, assigned once when the campaign was written and stored. */
  code: z.string(),
  /** Why the platform sent it back, when it did: the reviewer's note, null once approved. */
  decisionReason: z.string().nullable(),
  startsOn: z.string(),
  endsOn: z.string(),
  landingUrl: z.string().nullable(),
  /** How many influencers the campaign invited, and how many of them took the offer. */
  invited: z.number().int(),
  accepted: z.number().int(),
  /** Total reach across the campaign's daily metric rows, the same sum the campaign report shows. */
  reach: z.number().int(),
  /** The platforms the campaign runs on, derived from its invitations and coverages; empty until it has any. */
  platforms: z.array(z.string()),
  /** What the campaign asks for, as the wizard wrote it: the chips the card draws. */
  types: z.array(z.string()),
  /** Cash, gift or voucher. The third one pays in kind exactly as the second does. */
  compensation: z.string(),
  /** The language the content is expected in; null means nobody has said, not "Arabic". */
  contentLanguage: z.string().nullable(),
  /** Whether the content needs review before it counts. Stored; nothing gates on it yet. */
  requiresContentReview: z.boolean(),
  /** A voucher campaign's terms, in the campaign's own currency. Null on a cash or gift campaign. */
  voucherName: z.string().nullable(),
  voucherDescription: z.string().nullable(),
  voucherValue: z.number().int().nullable(),
  /** The hours it can be worked at each branch: several windows per branch, none for a branch without. */
  branchSlots: z.array(
    z.object({
      branchId: z.string().uuid(),
      weekday: z.number().int(),
      /** A local wall-clock time at that branch, "HH:MM:SS" as the database stores it. */
      startsAt: z.string(),
      endsAt: z.string(),
    }),
  ),
  /**
   * The chosen windows that no longer exist at their branch, because the branch moved its hours.
   *
   * The campaign's times are the record, so these are not repaired - she is refused rather than moved to the
   * branch's current hours - and this is how the brand learns that a campaign of theirs cannot be booked.
   */
  branchSlotsMissing: z.array(
    z.object({
      branchId: z.string().uuid(),
      weekday: z.number().int(),
      startsAt: z.string(),
      endsAt: z.string(),
    }),
  ),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

const invitationSchema = z.object({
  id: z.string().uuid(),
  campaignId: z.string().uuid(),
  influencerId: z.string().uuid(),
  branchId: z.string().uuid().nullable(),
  status: z.string(),
  executionStatus: z.string(),
  offerNet: z.number().int().nullable(),
  /**
   * How the offer's amount was produced: REQUEST, POSTED_RATE, PROFILE_RATE, CAMPAIGN_AMOUNT or NONE (in kind).
   * Null on an invitation written before the column existed - the screen says NOT_RECORDED rather than inferring
   * the basis from her current rate, which would restate the basis of an old offer the day she edits her price.
   */
  offerSource: z.enum(['REQUEST', 'POSTED_RATE', 'PROFILE_RATE', 'CAMPAIGN_AMOUNT', 'NONE']).nullable(),
  visitAt: z.coerce.date().nullable(),
  checkedInAt: z.coerce.date().nullable(),
  expiresAt: z.coerce.date().nullable(),
  // `qrToken`, `trackingCode` and `couponCode` are deliberately absent. They are her credentials, not the brand's:
  // the token is what checks somebody in, and the two codes are what she posts. The portal reads none of the three
  // from any response (searched, 0 occurrences), so the document stops promising them and `brandInvitation` strips
  // them from the payload - a field removed from the document but left in the body is the same secret on the wire.
  proposedNet: z.number().int().nullable(),
  priceApprovedAt: z.coerce.date().nullable(),
  proposedAt: z.coerce.date().nullable(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

/**
 * An invitation as a brand may see it: without the three credentials that are hers.
 *
 * The routes that answer one invitation return the row the database wrote, and the row carries the check-in token
 * and the two codes she posts. A brand holding the token can check somebody in or pass it on, so it leaves the
 * payload here rather than at each call site - one place to be wrong instead of five.
 */
const CREDENTIALS = ['qrToken', 'trackingCode', 'couponCode'] as const;

function brandInvitation<T extends Record<string, unknown>>(row: T): Omit<T, 'qrToken' | 'trackingCode' | 'couponCode'> {
  const copy: Record<string, unknown> = { ...row };
  for (const field of CREDENTIALS) delete copy[field];
  return copy as Omit<T, 'qrToken' | 'trackingCode' | 'couponCode'>;
}

const campaignDetailSchema = campaignSchema.extend({
  branchIds: z.array(z.string().uuid()),
  /** How many branches the campaign runs in, so a shared campaign cannot read as a single-branch one. */
  branchCount: z.number().int(),
  /** True when the payload is one branch's part of the campaign rather than the whole of it. */
  figuresScopedToBranches: z.boolean(),
  // myRating is this brand's own score for that influencer on this campaign, null until it rates.
  /**
   * The invitation rows this route actually returns, named one by one rather than extended from `invitationSchema`.
   *
   * `invitationSchema` is the whole row, and it is right for the routes that answer one invitation from a select of
   * the whole row. This list is built from a narrower select, so extending it advertised six fields the payload
   * never carried: `qrToken` (which must never reach a brand at all - it is a check-in credential, and a brand
   * holding one can check somebody in or pass it on), `checkedInAt`, `trackingCode`, `couponCode`, `expiresAt` and
   * `updatedAt`. A generated client believed in six values that were always `undefined`.
   *
   * Each of the six is removed rather than added to the payload, because no screen asks for it today. The two that
   * are nearest to being wanted are named so the next person does not have to re-derive them: `checkedInAt` is the
   * field a campaign page reads once it shows check-in state, and the invite-expiry line the portal draws today
   * comes from the campaign's own deadline, not from a per-invitation `expiresAt`.
   */
  invitations: z.array(
    z.object({
      id: z.string().uuid(),
      campaignId: z.string().uuid(),
      influencerId: z.string().uuid(),
      influencerName: z.string(),
      branchId: z.string().uuid().nullable(),
      status: z.string(),
      executionStatus: z.string(),
      offerNet: z.number().int().nullable(),
      offerSource: z.enum(['REQUEST', 'POSTED_RATE', 'PROFILE_RATE', 'CAMPAIGN_AMOUNT', 'NONE']).nullable(),
      proposedNet: z.number().int().nullable(),
      proposedAt: z.coerce.date().nullable(),
      priceApprovedAt: z.coerce.date().nullable(),
      visitAt: z.coerce.date().nullable(),
      createdAt: z.coerce.date(),
      // A booked visit whose day ended with nothing submitted. A reading, not a state.
      late: z.boolean(),
      myRating: z.object({ score: z.number().int(), comment: z.string().nullable() }).nullable(),
      // الفئة as the discovery tile computes it, so the offers table prints the band the brand already saw on the
      // card rather than a hand-set label that can disagree with it. Null only when the platform has no bands.
      tier: z.string().nullable(),
    }),
  ),
});

/**
 * What the wizard knows at the fourth step, before a campaign exists: the branches it chose, the pay shape, the
 * payment model, and who it is inviting.
 *
 * No prices. The portal holds an influencer's profile rate and nothing per post type, so a price from the client
 * would differ from the offer the campaign then sends - on the screen where the brand decides to commit. The
 * server prices each person through the same code the invitations use.
 */
const campaignQuoteBody = z.object({
  branchIds: z.array(z.string().uuid()).min(1).max(50),
  compensation: z.enum(['CASH', 'GIFT', 'VOUCHER']),
  paymentModel: z.enum(['PER_INFLUENCER', 'CAMPAIGN_TOTAL']),
  /** The campaign's own amount, used for a PER_INFLUENCER offer when she has no posted rate for the post type. */
  amountPerInfluencer: z.number().int().min(0).max(100_000_000).nullable().optional(),
  /** The campaign's ceiling, carried back on the quote so the screen can compare the two. */
  budget: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
  /**
   * The post types the campaign will carry. One type prices a PER_INFLUENCER offer at her rate for it; several
   * types have no single rate to read, which is the campaign's own amount - the same rule the invitations follow.
   */
  campaignTypes: z.array(z.string()).max(10).optional(),
  influencerIds: z.array(z.string().uuid()).max(500).default([]),
});

/**
 * The money box: dues, the platform's fee, VAT and the total that will be reserved.
 *
 * `fee`, `vat` and `total` are null when the country has no fee rate anywhere, and `priceable` says why - a total
 * built on a rate nobody set is an invented figure. `vatApplicable` is the state the portal needs to omit the VAT
 * line instead of printing a zero that would claim VAT was computed. `refused` names the influencers the
 * invitations would also refuse, with the reason, so the screen can say who cannot be priced rather than quietly
 * quoting a smaller number.
 */
const campaignQuoteSchema = z.object({
  countryCode: z.string().nullable(),
  currency: z.string(),
  compensation: z.string(),
  paymentModel: z.string(),
  participants: z.number().int(),
  refused: z.array(z.object({ influencerId: z.string().uuid(), displayName: z.string().nullable(), reason: z.enum(['NO_RATE', 'RATE_CURRENCY_MISMATCH']) })),
  budget: z.number().int().nullable(),
  dues: z.number().int(),
  feeRateBp: z.number().int().nullable(),
  feeRateSource: z.enum(['country', 'global', 'unset']),
  vatRateBp: z.number().int().nullable(),
  vatApplicable: z.boolean(),
  fee: z.number().int().nullable(),
  vat: z.number().int().nullable(),
  total: z.number().int().nullable(),
  giftFeeAmount: z.number().int().nullable(),
  priceable: z.boolean(),
  reason: z.string().nullable(),
});

@ApiTags('brand')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Brand-Id', required: false, description: 'Optional restatement of the brand the session is signed in to; the token decides' })
@UseGuards(BrandWorkspaceGuard)
@Controller('v1/brand/campaigns')
export class CampaignsController {
  constructor(
    private readonly campaigns: CampaignsService,
    private readonly pricing: CampaignPricingService,
  ) {}

  @ZodApi({
    summary: 'Campaigns of this brand',
    query: z.object({ status: campaignStatusFilter.optional() }),
    response: { schema: campaignSchema, isArray: true },
  })
  @Get()
  @BrandRoles(...MARKETING_AND_FINANCE_ROLES)
  // A branch staff member holding `campaigns.view` reaches the list, and `branchScope()` in the service is what
  // keeps it to the campaigns touching her branch: a campaign in three branches must not report its totals to one.
  @RequirePermission(PERMISSIONS.CAMPAIGNS_VIEW)
  list(@Req() req: any, @Query('status') status?: CampaignStatusValue) {
    return this.campaigns.list(req.brand, status);
  }

  /**
   * Declared before `:id`, or the router reads "search" as a campaign id.
   */
  @ZodApi({
    summary: 'One page of this brand\'s campaigns, with the count the filter matches',
    query: z.object({
      page: z.coerce.number().int().min(1).optional(),
      pageSize: z.coerce.number().int().min(1).max(50).optional(),
      status: campaignStatusFilter.optional(),
      q: z.string().optional(),
      type: z.enum(['BRANCH_VISIT', 'DELIVERY_REVIEW', 'POST_SHARE', 'POST_PUBLISH']).optional(),
    }),
    response: z.object({ items: z.array(campaignSchema), total: z.number().int(), limit: z.number().int(), page: z.number().int() }),
  })
  @Get('search')
  @BrandRoles(...MARKETING_ROLES)
  // The same door the list above carries. Without it a branch staff member holding `campaigns.view` could read the
  // list and not the page of it, so the grid's paging answered «Branch staff can only use check-in» after the page
  // had already rendered - the portal's own /api/campaigns proxy calls this route.
  @RequirePermission(PERMISSIONS.CAMPAIGNS_VIEW)
  search(@Req() req: any, @Query() query: Record<string, string>) {
    return this.campaigns.search(req.brand, campaignSearchSchema.parse(query));
  }

  /**
   * Declared before `:id` for the same reason as `search`.
   *
   * A pure read: it creates no campaign, reserves nothing and writes no row. The portal draws the money box
   * from it before the wizard is submitted, and it runs the same arithmetic the charge will run.
   */
  @ZodApi({
    summary: 'Price a campaign the wizard has not saved yet: dues, fee, VAT and the total that will be reserved',
    body: campaignQuoteBody,
    response: campaignQuoteSchema,
  })
  @Post('quote')
  // 200, not the 201 a POST defaults to: nothing was created.
  @HttpCode(200)
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  quote(@Req() req: any, @Body(new ZodPipe(campaignQuoteBody)) body: z.infer<typeof campaignQuoteBody>) {
    return this.pricing.quoteDraft(req.brand.brandId, body);
  }

  @ZodApi({ summary: 'Create a campaign', body: createCampaignSchema, response: campaignSchema })
  @Post()
  @BrandRoles(...MARKETING_ROLES)
  create(@Req() req: any, @Body(new ZodPipe(createCampaignSchema)) body: any) {
    return this.campaigns.create(req.brand, body);
  }

  @ZodApi({ summary: 'One campaign with its branches and invitations', response: campaignDetailSchema })
  @Get(':id')
  @BrandRoles(...MARKETING_AND_FINANCE_ROLES)
  detail(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.campaigns.detail(req.brand, id);
  }

  @ZodApi({
    summary: "One campaign's settlement ledger: the rows and the totals above them",
    response: settlementLedgerSchema,
  })
  @Get(':id/settlements')
  @BrandRoles(...FINANCE_ROLES)
  settlements(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.campaigns.settlementsFor(req.brand, id);
  }

  @ZodApi({ summary: 'Update a campaign', body: updateCampaignSchema, response: campaignSchema })
  @Patch(':id')
  @BrandRoles(...MARKETING_ROLES)
  update(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(updateCampaignSchema)) body: any) {
    return this.campaigns.update(req.brand, id, body);
  }

  @ZodApi({
    summary: 'Delete a draft campaign. Anything approved, paid or launched keeps its record.',
    response: z.object({ deleted: z.boolean() }),
  })
  @Delete(':id')
  @BrandRoles(...MARKETING_ROLES)
  remove(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.campaigns.remove(req.brand, id);
  }

  @ZodApi({ summary: 'Move a campaign through its state machine', body: transitionSchema, response: campaignSchema })
  @Post(':id/status')
  @BrandRoles(...MARKETING_ROLES)
  transition(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(transitionSchema)) body: any) {
    return this.campaigns.transition(req.brand, id, body.status);
  }

  @ZodApi({
    summary: "The campaign's daily figures over a window",
    query: z.object({ days: z.coerce.number().int().min(1).max(365).optional() }),
    response: z.object({
      campaignId: z.string().uuid(),
      currency: z.string().length(3),
      windowDays: z.number().int(),
      // DEMO, MEASURED, MIXED, or null when the window holds no labelled reading. The screen labels the chart from
      // this, and the portal cannot label what the response does not carry.
      seriesSource: z.enum(['DEMO', 'MEASURED', 'MIXED']).nullable(),
      days: z.array(z.object({ day: z.string(), reach: z.number().int(), clicks: z.number().int(), couponRedemptions: z.number().int(), visits: z.number().int(), impressions: z.number().int().nullable(), likes: z.number().int().nullable(), source: z.enum(['DEMO', 'MEASURED', 'MIXED']).nullable() })),
      totals: z.object({ reach: z.number().int(), clicks: z.number().int(), couponRedemptions: z.number().int(), visits: z.number().int(), impressions: z.number().int().nullable(), likes: z.number().int().nullable() }).nullable(),
      metricsNote: z.string().nullable(),
    }),
  })
  @Get(':id/series')
  @BrandRoles(...MARKETING_AND_FINANCE_ROLES)
  series(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Query('days') days?: string) {
    return this.campaigns.series(req.brand, id, parseWindow(days));
  }

  @ZodApi({
    summary: 'Approve the price an influencer proposed for an invitation',
    response: invitationSchema,
  })
  @Post(':id/invitations/:invitationId/approve-price')
  @BrandRoles(...MARKETING_AND_FINANCE_ROLES)
  async approvePrice(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Param('invitationId', ParseUUIDPipe) invitationId: string) {
    return brandInvitation(await this.campaigns.approvePrice(req.brand, id, invitationId, req.user?.id ?? null));
  }

  @ZodApi({
    summary: 'Reject the price an influencer proposed; the invitation returns to the price it was offered',
    body: z.object({ note: z.string().trim().max(1000).optional() }),
    response: invitationSchema,
  })
  @HttpCode(200)
  @Post(':id/invitations/:invitationId/reject-price')
  @BrandRoles(...MARKETING_AND_FINANCE_ROLES)
  rejectPrice(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('invitationId', ParseUUIDPipe) invitationId: string,
    @Body(new ZodPipe(z.object({ note: z.string().trim().max(1000).optional() }))) body: { note?: string },
  ) {
    return this.campaigns.rejectPrice(req.brand, id, invitationId, req.user?.id ?? null, body?.note ?? null).then(brandInvitation);
  }

  @ZodApi({
    summary: 'The selection a draft campaign is holding until it goes live',
    response: z.object({
      items: z.array(z.object({ influencerId: z.string().uuid(), branchId: z.string().uuid().nullable(), displayName: z.string() })),
      count: z.number().int(),
    }),
  })
  @Get(':id/invitees')
  // The selection a draft is holding, read by the same people who set it. Its PUT below and the invitation route
  // beside it both name these roles; this pair named none, so any brand-level member could read the queue.
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER', 'MARKETING_MANAGER')
  invitees(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.campaigns.invitees(req.brand, id);
  }

  @ZodApi({
    summary: 'Replace the queued selection',
    body: inviteeSelectionSchema,
    response: z.object({
      items: z.array(z.object({ influencerId: z.string().uuid(), branchId: z.string().uuid().nullable(), displayName: z.string() })),
      count: z.number().int(),
    }),
  })
  @Put(':id/invitees')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER', 'MARKETING_MANAGER')
  setInvitees(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(inviteeSelectionSchema)) body: any) {
    return this.campaigns.setInvitees(req.brand, id, body);
  }

  @ZodApi({
    summary: 'Invite influencers to a campaign',
    body: inviteSchema,
    // The body is the batch result, not the raw rows: a repeat invitation of the same influencer
    // creates nothing and reports it as skipped, so the caller can tell "sent" from "already invited".
    response: z.object({
      created: z.number().int(),
      skipped: z.number().int(),
      invitations: z.array(invitationSchema),
      // The visit windows the branch was missing, derived at send time. Empty when the branch already
      // had them, or when it makes no visit promise at all.
      derivedVisitWindows: z.array(
        z.object({
          branchId: z.string().uuid(),
          branchName: z.string(),
          dayOfWeek: z.number().int(),
          startsAt: z.string(),
          endsAt: z.string(),
          maxVisitors: z.number().int(),
        }),
      ),
      // Present only when the call named a group: what the group held, what went out, and why anything
      // did not, so the screen can report it without re-deriving the answer.
      fromGroup: z
        .object({
          id: z.string().uuid(),
          name: z.string(),
          resolved: z.number().int(),
          invited: z.number().int(),
          skipped: z.number().int(),
        })
        .optional(),
      skippedMembers: z
        .array(z.object({ influencerId: z.string().uuid(), reason: z.enum(['ALREADY_INVITED', 'NOT_AVAILABLE']) }))
        .optional(),
    }),
  })
  @Post(':id/invitations')
  @BrandRoles(...MARKETING_ROLES)
  async invite(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(inviteSchema)) body: any) {
    const result = await this.campaigns.invite(req.brand, id, body, req.user.id);
    // Every row in the batch, stripped the same way a single one is: this route hands back the invitations it
    // just wrote, and each of them carries her check-in token and her two codes.
    return { ...result, invitations: result.invitations.map(brandInvitation) };
  }
}

@ApiTags('brand')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Brand-Id', required: false, description: 'Optional restatement of the brand the session is signed in to; the token decides' })
@UseGuards(BrandWorkspaceGuard)
@Controller('v1/brand')
export class BranchOpsController {
  constructor(private readonly campaigns: CampaignsService) {}

  @ZodApi({
    summary: 'Check a booked visit in by its code, on the day it was booked',
    body: z.object({ token: z.string().min(8) }),
    response: invitationSchema,
  })
  @Post('checkin')
  @AllowBranchStaff()
  async checkIn(
    @Req() req: any,
    @Body(new ZodPipe(z.object({ token: z.string().min(8), branchId: z.string().uuid().optional() }))) body: any,
  ) {
    return brandInvitation(await this.campaigns.checkIn(req.brand, body.token, body.branchId));
  }

  @ZodApi({
    summary: 'Redeem a coupon at the branch',
    body: z.object({ code: z.string().min(2) }),
    response: z.object({ campaignId: z.string().uuid(), couponCode: z.string() }),
  })
  @Post('coupons/redeem')
  @AllowBranchStaff()
  redeem(@Req() req: any, @Body(new ZodPipe(z.object({ code: z.string().min(2) }))) body: any) {
    return this.campaigns.redeemCoupon(req.brand, body.code);
  }
}
