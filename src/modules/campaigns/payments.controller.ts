import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { calendarDay } from '../../common/calendar-day.js';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { BrandRoles, BrandWorkspaceGuard, FINANCE_ROLES } from '../brands/brand-workspace.guard.js';
import { PaymentsService, reviewSchema, submitReceiptSchema } from './payments.service.js';
import { CampaignsService } from './campaigns.service.js';
import type { CampaignStatusValue } from './state.js';
import { campaignCompensation, campaignStatus, paymentStatus } from '../../db/schema/enums.js';

const bankSchema = z
  .object({ bankName: z.string(), accountName: z.string(), iban: z.string() })
  .nullable();

const paymentSummarySchema = z.object({
  campaignId: z.string().uuid(),
  state: z.string(),
  currency: z.string().length(3),
  // Which question this answer is. 'payment' means a receipt exists and the money fields are the frozen
  // figures it was written with; 'provisional' means nobody has paid and they are today's quote. A screen
  // that prints money needs this to know whether it is showing what was charged or what is owed.
  source: z.enum(['payment', 'provisional']),
  // The campaign's own budget as the brand set it, which is not what an influencer receives.
  budget: z.number().int(),
  // What the agreed invitations sum to: the influencer's share, and the only one of these figures that is
  // read from the agreements rather than frozen on a receipt.
  influencerCost: z.number().int(),
  feeRateBp: z.number().int().nullable(),
  feeAmount: z.number().int().nullable(),
  vatRateBp: z.number().int().nullable(),
  vatAmount: z.number().int().nullable(),
  totalDue: z.number().int().nullable(),
  // Whether a receipt can be submitted right now: a total exists, the method the receipt names has a
  // destination configured, the campaign is in a state `submit()` accepts, and no receipt has been submitted
  // yet. False on a campaign that has already paid, and false on one that is paused or finished.
  payable: z.boolean(),
  // Whether the campaign can be paid out of the brand's own balance instead. It answers to the bill alone -
  // the balance is money already on the platform and needs no bank account, no InstaPay address and no wallet
  // number - so a funded brand is never blocked from spending it by an empty console field.
  payableByBalance: z.boolean(),
  bank: bankSchema,
  /** The InstaPay address to send to, or null when nobody has set one: that method is not available yet. */
  instapay: z.string().nullable(),
  /** The platform's wallet numbers, empty when none are set. */
  wallets: z.array(z.object({ provider: z.string(), number: z.string() })),
  /**
   * The methods this panel may draw, derived once here: a method with no destination is one a brand cannot complete,
   * so it is named by its absence rather than drawn as an empty block.
   */
  methodsAvailable: z.array(z.enum(['BANK_TRANSFER', 'INSTAPAY', 'DIGITAL_WALLET', 'WALLET_BALANCE'])),
  payment: z
    .object({
      id: z.string().uuid(),
      amount: z.number().int(),
      currency: z.string().length(3),
      feeRateBp: z.number().int().nullable(),
      // The breakdown the row stores, so a past receipt reads as a total and its parts rather than a total
      // alone. For an in-kind campaign the last two are the fee per participant and the count it was
      // multiplied by; both are null on a receipt written before those columns existed (#514).
      influencerCost: z.number().int().nullable(),
      serviceFee: z.number().int().nullable(),
      vatAmount: z.number().int().nullable(),
      vatRateBp: z.number().int().nullable(),
      giftFeeAmount: z.number().int().nullable(),
      giftParticipants: z.number().int().nullable(),
      // The receipt's own state, and the reason `source` is not the whole answer: a row exists as soon as
      // anything is submitted, including a receipt the platform later rejected. A reader that needs to know
      // whether money was taken must read this, not `source`.
      status: z.string(),
      reference: z.string().nullable(),
      submittedAt: z.coerce.date(),
      reviewedAt: z.coerce.date().nullable(),
      reviewNote: z.string().nullable(),
    })
    .nullable(),
});

/**
 * The top-up panel's whole answer: the quote for what is still unpaid, and the standing top-up beside it.
 *
 * The standing payment is answered in every state, not only while it waits for review - a rejected top-up is the
 * one a brand most needs to see, because its review note says what to fix.
 */
const standingTopupSchema = z
  .object({
    id: z.string().uuid(),
    amount: z.number().int(),
    currency: z.string().length(3),
    status: z.string(),
    submittedAt: z.coerce.date(),
    reviewedAt: z.coerce.date().nullable(),
    reviewNote: z.string().nullable(),
  })
  .nullable();

const topupQuoteSchema = z.object({
  campaignId: z.string().uuid(),
  currency: z.string().length(3),
  // Empty when there is nothing left to quote - which is exactly the state after a top-up is filed, so the
  // standing payment below is what the screen draws in that case.
  rows: z.array(z.object({ invitationId: z.string().uuid(), influencerId: z.string().uuid(), displayName: z.string() })),
  influencerCost: z.number().int().optional(),
  feeRateBp: z.number().int().nullable().optional(),
  feeAmount: z.number().int().nullable().optional(),
  vatRateBp: z.number().int().nullable().optional(),
  vatAmount: z.number().int().nullable().optional(),
  totalDue: z.number().int().nullable(),
  standingTopup: standingTopupSchema,
});

const paymentRowSchema = z.object({
  id: z.string().uuid(),
  campaignId: z.string().uuid(),
  campaignName: z.string(),
  brandName: z.string(),
  amount: z.number().int(),
  // The brief's budget and the platform's cut on it, so an admin reads the fee instead of computing it.
  // Null is not a missing figure: it means this kind of payment has no such number. A balance payment
  // transferred nothing, so it carries no receipt and no fee to read.
  budget: z.number().int().nullable().describe('Null when this kind of payment has no budget figure, not when the figure is missing.'),
  feeAmount: z.number().int().nullable().describe('Null when this kind of payment has no fee figure, not when the figure is missing.'),
  currency: z.string().length(3),
  feeRateBp: z.number().int(),
  // The stored object key. An admin needs it to open the receipt they are being asked to approve.
  // Null for a payment made from the brand balance: nothing was transferred, so there is no receipt.
  receiptKey: z.string().nullable(),
  reference: z.string().nullable(),
  // Where the money came from, for the methods that are not a plain bank transfer: an admin checking a
  // statement finds an InstaPay transfer by this address and a wallet transfer by the provider and number.
  // All three are null for a bank transfer and for a balance payment, which transferred nothing.
  instapayAddress: z.string().nullable(),
  walletProvider: z.string().nullable(),
  walletPhone: z.string().nullable(),
  // CAMPAIGN pays the campaign and starts it; TOPUP pays only for participants added after the cost was fixed.
  // The enum is in the document rather than only in the source: a consumer dispatches its whole rendering on
  // this field, and the guess that costs money is the one that draws a top-up as a campaign.
  kind: z.enum(['CAMPAIGN', 'TOPUP']).describe('CAMPAIGN pays the campaign itself; TOPUP pays only for participants added after the cost was fixed.'),
  // Who a top-up is for. Approving money for an unnamed person is the wrong shape for a review queue, so the
  // covered agreements travel on the row: her name, her handle when we hold one, and the amount agreed for her.
  // Null on a campaign payment, which covers no particular agreement.
  coveredInvitations: z
    .array(
      z.object({
        invitationId: z.string().uuid(),
        influencerId: z.string().uuid(),
        displayName: z.string(),
        handle: z.string().nullable().describe('Null when no account row is held for her; her name still identifies her.'),
        offerNet: z.number().int().nullable().describe('The amount agreed for her: the approved counter when there is one, the offer otherwise.'),
      }),
    )
    .nullable()
    .describe('The agreements a top-up pays for. Null on a campaign payment, which covers none in particular.'),
  fundingSource: z.string(),
  status: z.string(),
  campaignStatus: z.string(),
  submittedAt: z.coerce.date(),
  reviewedAt: z.coerce.date().nullable(),
  reviewNote: z.string().nullable(),
  // When someone checked the transfer landed. Null until then, and the approval refuses while it is null.
  verifiedAt: z.coerce.date().nullable(),
});

/**
 * The billing page's batched read: every campaign's money, in one request.
 *
 * It sits on its own path rather than under `v1/brand/campaigns`, because that path already carries `GET :id`
 * and a page of ids would be read as one campaign's id.
 */
const paymentSummariesQuery = z.object({
  // One parameter, comma separated, because a page asks for its campaigns and nothing else: a repeated
  // parameter would let a caller send a list the document cannot describe in one place.
  ids: z
    .string()
    .min(1)
    .transform((value) => value.split(',').map((part) => part.trim()).filter(Boolean))
    // A page's worth, not a brand's whole history: the screen asks for what it is about to draw, and an
    // unbounded list would be a way to make one request do the work of the report.
    .pipe(z.array(z.string().uuid()).min(1).max(200)),
});

@ApiTags('brand')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Brand-Id', required: false, description: 'Optional restatement of the brand the session is signed in to; the token decides' })
@UseGuards(BrandWorkspaceGuard)
@Controller('v1/brand')
export class BrandPaymentSummariesController {
  constructor(private readonly payments: PaymentsService) {}

  @ZodApi({
    summary: "The billing header's three figures per currency: reserved, paid this quarter, and the wallet balance",
    response: z.object({
      quarter: z.object({
        from: z.string().datetime(),
        to: z.string().datetime(),
        // The same window as calendar days in the brand's operating day. `from` is an instant, and an instant is
        // only readable in a zone: Cairo's 1 October is 30 September in UTC, so a label derived from `from` can name
        // the quarter before. These are the days the quarter actually starts and ends on.
        fromDay: calendarDay,
        toDay: calendarDay,
        label: z.string(),
      }),
      // Named so the tile's caption can say what «جارية» covers instead of leaving it to the reader.
      reservedStates: z.array(z.string()),
      currencies: z.array(
        z.object({
          currency: z.string().length(3),
          // Money committed to campaigns that have not paid yet.
          reserved: z.number().int(),
          // Approved receipts whose approval date is inside this calendar quarter.
          paidThisQuarter: z.number().int(),
          walletAvailable: z.number().int(),
        }),
      ),
    }),
  })
  @Get('billing-summary')
  @BrandRoles(...FINANCE_ROLES)
  billingSummary(@Req() req: any) {
    return this.payments.billingSummary(req.brand);
  }

  @ZodApi({
    summary: "The money summary of every campaign a page is about to draw, in one request",
    query: paymentSummariesQuery,
    response: z.object({ items: z.array(paymentSummarySchema), missing: z.array(z.string().uuid()) }),
  })
  @Get('campaign-payment-summaries')
  @BrandRoles(...FINANCE_ROLES)
  summaries(@Req() req: any, @Query(new ZodPipe(paymentSummariesQuery)) query: z.infer<typeof paymentSummariesQuery>) {
    return this.payments.summaries(query.ids, req.brand);
  }
}

/** A brand reads what it owes and submits its transfer receipt. */
@ApiTags('brand')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Brand-Id', required: false, description: 'Optional restatement of the brand the session is signed in to; the token decides' })
@UseGuards(BrandWorkspaceGuard)
@Controller('v1/brand/campaigns')
export class BrandPaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @ZodApi({ summary: 'What this campaign costs and where to transfer it', response: paymentSummarySchema })
  @Get(':id/payment')
  @BrandRoles(...FINANCE_ROLES)
  summary(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.payments.summary(id, req.brand);
  }

  @ZodApi({
    summary: 'Pay this campaign out of the brand balance instead of a bank transfer',
    // The body carries nothing, and it says so rather than being absent: the total is computed from the
    // campaign's agreed lines and the country's rates, never supplied by the caller.
    body: z.object({}),
    response: paymentRowSchema.partial(),
  })
  @Post(':id/payment/from-balance')
  @BrandRoles(...FINANCE_ROLES)
  payFromBalance(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.payments.payFromBalance(id, req.brand, req.user.id);
  }

  @ZodApi({ summary: 'Submit a bank transfer receipt', body: submitReceiptSchema, response: paymentRowSchema.partial() })
  @Post(':id/payment')
  @BrandRoles(...FINANCE_ROLES)
  submit(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(submitReceiptSchema)) body: z.infer<typeof submitReceiptSchema>,
  ) {
    return this.payments.submit(id, req.brand, req.user.id, body);
  }

  @ZodApi({ summary: 'What a top-up for the participants added late would cost, and the top-up already filed', response: topupQuoteSchema })
  @Get(':id/topup')
  @BrandRoles(...FINANCE_ROLES)
  topupQuote(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.payments.topupQuote(id, req.brand);
  }

  @ZodApi({ summary: 'Submit a transfer receipt for the participants added late', body: submitReceiptSchema, response: paymentRowSchema.partial() })
  @Post(':id/topup')
  @BrandRoles(...FINANCE_ROLES)
  submitTopup(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(submitReceiptSchema)) body: z.infer<typeof submitReceiptSchema>,
  ) {
    // Every fact the schema validated travels on. This line used to pass three of the six and drop the
    // method's own address or wallet, so the service could not have stored them even if it wanted to.
    return this.payments.submitTopup(id, req.brand, req.user.id, {
      source: body.method,
      receiptKey: body.receiptKey,
      reference: body.reference,
      instapayAddress: body.instapayAddress,
      walletProvider: body.walletProvider,
      walletPhone: body.walletPhone,
    });
  }

  @ZodApi({
    summary: 'File a top-up for the participants added late, paid from the brand balance. It still waits for the platform to approve it',
    body: z.object({}),
    response: paymentRowSchema.partial(),
  })
  @Post(':id/topup/from-balance')
  @BrandRoles(...FINANCE_ROLES)
  submitTopupFromBalance(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.payments.submitTopup(id, req.brand, req.user.id, { source: 'BALANCE' });
  }
}

/** An admin accepts a submitted campaign into awaiting payment, or sends it back to draft. */
@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('PLATFORM_ADMIN')
@Controller('v1/admin/campaigns')
export class AdminCampaignReviewController {
  constructor(
    private readonly payments: PaymentsService,
    private readonly campaigns: CampaignsService,
  ) {}

  @ZodApi({
    summary: 'Move any campaign through its state machine, including a draft straight to active',
    body: z.object({ status: z.enum(campaignStatus.enumValues) }),
    response: z.object({ id: z.string().uuid(), status: z.string() }).passthrough(),
  })
  @Post(':id/status')
  status(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(z.object({ status: z.enum(campaignStatus.enumValues) }))) body: { status: CampaignStatusValue }) {
    return this.campaigns.adminTransition(id, body.status);
  }

  @ZodApi({
    summary: "What the campaign costs: the agreed prices, the fee and its rate, VAT and its rate, the total",
    response: z.object({
      campaignId: z.string().uuid(),
      campaignStatus: z.string(),
      // Cash or gift. The console must never infer it from a zero influencer cost: that is the guess a
      // money screen cannot make.
      compensation: z.enum(campaignCompensation.enumValues),
      currency: z.string(),
      agreedInvitations: z.number().int(),
      pendingInvitations: z.number().int(),
      influencerCost: z.number().int(),
      // The same total, summed from the lines below in the same pass, so the console can compare two
      // numbers the API produced instead of adding anything up in the browser.
      linesTotal: z.number().int(),
      // Who the cost is made of: exactly the invitations that reached an agreement, which is the set the
      // total sums - not everyone invited and not everyone who accepted. A decline changes neither.
      lines: z.array(
        z.object({
          invitationId: z.string().uuid(),
          influencerId: z.string().uuid(),
          displayName: z.string(),
          amount: z.number().int(),
          // A code, never a sentence: the console owns the Arabic words for it.
          // GIFT for a participant on a gift campaign: she is on the list with no amount of her own,
          // because she is who the fixed fee is charged for.
          basis: z.enum(['OFFER_ACCEPTED', 'COUNTER_APPROVED', 'GIFT']),
          invitationStatus: z.string(),
        }),
      ),
      budget: z.number().int().nullable(),
      // Every figure below is computed on the server. The console draws them; it never adds or rounds
      // them, because two implementations of one total is how a reviewer approves a number that was
      // never charged.
      feeRateBp: z.number().int().nullable(),
      // Whether the country's own rate applied, the global fallback did, or neither is set. The card
      // says why the number is what it is instead of asserting it.
      feeRateSource: z.enum(['country', 'global', 'unset', 'stored']),
      feeAmount: z.number().int().nullable(),
      vatRateBp: z.number().int().nullable(),
      vatAmount: z.number().int().nullable(),
      totalDue: z.number().int().nullable(),
      // `payment` means these are the figures stored on the receipt the brand paid against; `provisional`
      // means nobody has paid yet and this is today's quote.
      source: z.enum(['payment', 'provisional']),
      paymentId: z.string().uuid().nullable(),
    }),
  })
  @Get(':id/cost')
  cost(@Param('id', ParseUUIDPipe) id: string) {
    return this.payments.costRead(id);
  }

  @ZodApi({
    summary: "The campaign's payment, or a null payment that says it has not been paid",
    response: z.object({
      campaignId: z.string().uuid(),
      campaignStatus: z.string(),
      payment: paymentRowSchema
        .extend({
          feeAmount: z.number().int().nullable(),
          budget: z.number().int().nullable(),
          campaignCurrency: z.string(),
          campaignName: z.string(),
          brandName: z.string(),
          organizationName: z.string(),
          submittedBy: z.object({ id: z.string().uuid(), name: z.string().nullable() }),
          reviewedBy: z.object({ id: z.string().uuid(), name: z.string().nullable() }).nullable(),
        })
        .nullable(),
    }),
  })
  @Get(':id/payment')
  payment(@Param('id', ParseUUIDPipe) id: string) {
    return this.payments.forCampaign(id);
  }

  @ZodApi({
    summary: 'Accept a submitted campaign into awaiting payment',
    body: z.object({ note: z.string().max(1000).optional() }),
    response: z.object({ id: z.string().uuid(), status: z.string(), reviewedBy: z.string().uuid(), decisionReason: z.string().nullable() }),
  })
  @Post(':id/approve')
  approve(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.payments.reviewSubmission(id, req.user.id, 'APPROVED');
  }

  @ZodApi({
    summary: 'Send a submitted campaign back to draft, with the reason the brand will read',
    // Required, and the route's pipe enforces it: this line said optional, which told a client the
    // opposite of what the server does.
    body: z.object({ note: z.string().min(1).max(1000) }),
    response: z.object({ id: z.string().uuid(), status: z.string(), reviewedBy: z.string().uuid(), decisionReason: z.string().nullable() }),
  })
  @Post(':id/reject')
  reject(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(z.object({ note: z.string().min(1).max(1000) }))) body: { note: string },
  ) {
    // Required here rather than only in the form: the reason is what the brand reads on its own
    // campaign, so a rejection that says nothing is the dead end this note exists to close. A direct
    // call cannot produce a silent rejection either.
    return this.payments.reviewSubmission(id, req.user.id, 'REJECTED', body.note);
  }
}

/** The admin's transfer queue, and the decision that activates a campaign. */
@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('PLATFORM_ADMIN')
@Controller('v1/admin/payments')
export class AdminPaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @ZodApi({
    summary: 'Bank transfer receipts awaiting review',
    query: z.object({ status: z.enum(paymentStatus.enumValues).optional() }),
    response: z.object({ items: z.array(paymentRowSchema), total: z.number().int(), limit: z.number().int() }),
  })
  @Get()
  queue(@Query('status') status?: string) {
    return this.payments.queue(status);
  }

  @ZodApi({
    summary: 'One transfer, with the campaign it pays for and who submitted and reviewed it',
    response: paymentRowSchema.extend({
      // The payment's own currency, next to the campaign's: the fee was charged on the budget, and the
      // amount is what was actually transferred. Both travel, neither is converted, and neither is summed.
      campaignCurrency: z.string().length(3),
      organizationId: z.string().uuid(),
      organizationName: z.string(),
      brandId: z.string().uuid(),
      submittedBy: z.object({ id: z.string().uuid(), name: z.string().nullable() }),
      reviewedBy: z.object({ id: z.string().uuid(), name: z.string().nullable() }).nullable(),
    }),
  })
  @Get(':id')
  detail(@Param('id', ParseUUIDPipe) id: string) {
    return this.payments.detail(id);
  }

  @ZodApi({
    summary: 'A short-lived link to the receipt behind a submitted payment',
    response: z.object({ url: z.string(), expiresAt: z.number().int().nullable() }),
  })
  @Get(':id/receipt')
  receipt(@Param('id', ParseUUIDPipe) id: string) {
    return this.payments.receipt(id);
  }

  @ZodApi({
    summary: 'Record that the transfer behind a receipt was checked, which the approval then requires',
    // No fields: the check is "I looked at the statement and the money is there", and who did it and when
    // are the server's to write. Declared rather than left implicit because every operation that takes a
    // body has to describe it.
    body: z.object({}),
    response: paymentRowSchema,
  })
  @Post(':id/verify')
  verify(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.payments.verify(id, req.user.id);
  }

  @ZodApi({ summary: 'Approve a receipt, which activates its campaign', body: reviewSchema, response: paymentRowSchema })
  @Post(':id/approve')
  approve(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(reviewSchema)) body: z.infer<typeof reviewSchema>,
  ) {
    return this.payments.review(id, req.user.id, 'APPROVED', body.note);
  }

  @ZodApi({ summary: 'Reject a receipt, which returns its campaign to draft', body: reviewSchema, response: paymentRowSchema })
  @Post(':id/reject')
  reject(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(reviewSchema)) body: z.infer<typeof reviewSchema>,
  ) {
    return this.payments.review(id, req.user.id, 'REJECTED', body.note);
  }
}
