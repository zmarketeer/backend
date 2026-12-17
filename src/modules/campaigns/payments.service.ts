import { releaseQueuedInvitees } from './campaigns.service.js';

import { resolveRates, singleCountry, vatAmountFor, vatBase, type ResolvedRates } from './rates.js';
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { BrandContext } from '../../common/auth.types.js';
import { DB, schema, type Db } from '../../db/db.js';
import { agreedAmount, type AgreedAmount } from './settlements.service.js';
import { SettingsService } from '../platform/settings.service.js';
import { StorageService } from '../storage/storage.service.js';
import { BrandLedgerService } from '../wallet/brand-ledger.service.js';
import { ChatService } from '../chat/chat.service.js';
import { SettlementsService } from './settlements.service.js';
import { NotificationsService, type StagedPush } from '../notifications/notifications.service.js';
import { paymentReviewedRows, paymentSubmittedRows } from '../notifications/emitters.js';
import { assertCampaignTransition, type CampaignStatusValue } from './state.js';
import { recordAudit } from '../platform/audit.service.js';

/** How many transfers the queue draws at once. The total is counted separately and is not capped. */
export const QUEUE_LIMIT = 200;

/**
 * The methods that arrive with a receipt.
 *
 * Card is not among them: the platform takes no card, so a screen must not offer one. The platform wallet
 * balance is not among them either - it pays without a receipt and has its own endpoint, so accepting it
 * here would file a transfer row for money that never transferred.
 */
export const receiptMethodSchema = z.enum(['TRANSFER', 'INSTAPAY', 'DIGITAL_WALLET']);

export const submitReceiptSchema = z
  .object({
    // The receipt itself goes up through POST /v1/brand/uploads/object; this is the key it returned.
    receiptKey: z.string().min(1),
    reference: z.string().max(120).optional(),
    // Where the money landed. Defaulted rather than required so an older client that only ever had a bank
    // transfer keeps working, and the row still says which method it was.
    method: receiptMethodSchema.default('TRANSFER'),
    // The address an InstaPay transfer came from. Required for that method: without it an admin holding the
    // receipt cannot find the transfer on a statement, which is the only thing the receipt is for.
    instapayAddress: z.string().min(3).max(120).optional(),
    // The wallet the money went to, and the number it came from. Both, or the row cannot be matched.
    walletProvider: z.enum(['VODAFONE_CASH', 'ORANGE_CASH', 'WE_PAY', 'ETISALAT_CASH', 'BANK_WALLET']).optional(),
    walletPhone: z.string().min(6).max(20).optional(),
  })
  .superRefine((body, ctx) => {
    // The method decides which fact the row must carry. Checked here rather than in each screen so a new
    // client cannot file a method with the fields of another one.
    if (body.method === 'INSTAPAY' && !body.instapayAddress) {
      ctx.addIssue({ code: 'custom', path: ['instapayAddress'], message: 'An InstaPay transfer needs the address it was sent from' });
    }
    if (body.method === 'DIGITAL_WALLET' && (!body.walletProvider || !body.walletPhone)) {
      ctx.addIssue({ code: 'custom', path: ['walletProvider'], message: 'A wallet transfer needs the provider and the number it came from' });
    }
  });

export const reviewSchema = z.object({ note: z.string().max(1000).optional() });

export interface PaymentAmounts {
  budget: number;
  currency: string;
  feeRateBp: number | null;
  feeAmount: number | null;
  totalDue: number | null;
}

/**
 * The one place the fee arithmetic lives. A null rate means the platform has not configured a fee
 * yet, and every caller must say so rather than show a total a fee will later change.
 */
/**
 * The one state a bill cannot be paid from: a draft.
 *
 * You cannot pay for a campaign you have not submitted. A draft is the brand's scratchpad - influencers,
 * prices and deliverables can all still change - so taking money against it charges her for a plan that
 * may never run. This is the single named exclusion in a rule that otherwise asks only whether money is
 * owed, and it is written here, once, so nobody has to discover it later by watching the panel stay
 * silent.
 */
export const UNPAYABLE_STATES = ['DRAFT'] as const;

/**
 * What makes a bill payable: a bill above zero, a bank to transfer to, no receipt already standing, and a
 * campaign that has been submitted.
 *
 * Beyond the draft exclusion above, status is deliberately not part of it. A campaign that has finished,
 * or been canceled, can still owe money - a partial bill on a canceled campaign is money the brand still
 * has to settle - so a rule that gated on status left the panel silent on the one campaign that most
 * needs paying. The bill itself is the fact; the state is not.
 *
 * A bill of zero is not a bill: nothing is owed, so there is nothing to submit, and the screen stays
 * quiet without pretending money is outstanding.
 */
export function billIsPayable(input: {
  totalDue: number | null;
  bankConfigured: boolean;
  standingReceipt: boolean;
  status: string;
}): boolean {
  return (
    input.totalDue !== null &&
    input.totalDue > 0 &&
    input.bankConfigured &&
    !input.standingReceipt &&
    !(UNPAYABLE_STATES as readonly string[]).includes(input.status)
  );
}

/**
 * What a campaign costs: the agreed price of its influencers, the platform's fee on that cost, and VAT.
 *
 * The fee is a percentage of the influencer cost and never of the brief's budget - the budget is what a
 * brand planned before anyone answered, and charging a percentage of a plan would bill for money nobody
 * agreed to. VAT is a separate figure and null when it has not been settled: a zero would read as a rate
 * of nothing, which is a different claim from "not applied yet".
 */
export function computeCost(input: { influencerCost: number; feeRateBp: number | null; vatAmount: number | null }): {
  influencerCost: number;
  serviceFee: number | null;
  vatAmount: number | null;
  totalDue: number | null;
} {
  if (input.feeRateBp === null) {
    return { influencerCost: input.influencerCost, serviceFee: null, vatAmount: input.vatAmount, totalDue: null };
  }
  const serviceFee = Math.round((input.influencerCost * input.feeRateBp) / 10_000);
  const totalDue = input.influencerCost + serviceFee + (input.vatAmount ?? 0);
  return { influencerCost: input.influencerCost, serviceFee, vatAmount: input.vatAmount, totalDue };
}

/**
 * What a gift campaign costs: the fixed fee per participating influencer, and VAT on that fee.
 *
 * The influencer cost is genuinely zero - the gift is her value, and no money moves to her - so VAT falls on
 * the fee alone through the same `vatBase()` cash campaigns use. A country with no gift fee set refuses to
 * price rather than charging zero: a free campaign is a decision, and nobody made it.
 */
export function computeGiftCost(input: {
  participants: number;
  giftFeeAmount: number | null;
  vatRateBp: number | null;
}): { influencerCost: number; serviceFee: number; vatAmount: number | null; totalDue: number } {
  if (input.giftFeeAmount === null) {
    throw new BadRequestException({
      code: 'GIFT_FEE_NOT_SET',
      message: 'This country has no gift fee set, so a gift campaign cannot be priced here',
    });
  }
  const influencerCost = 0;
  const serviceFee = input.participants * input.giftFeeAmount;
  const vatAmount = vatAmountFor(vatBase({ influencerCost, serviceFee }), input.vatRateBp);
  return { influencerCost, serviceFee, vatAmount, totalDue: influencerCost + serviceFee + (vatAmount ?? 0) };
}

export function computePayment(budget: number, feeRateBp: number | null): PaymentAmounts {
  if (feeRateBp === null) return { budget, currency: '', feeRateBp: null, feeAmount: null, totalDue: null };
  const feeAmount = Math.round((budget * feeRateBp) / 10_000);
  return { budget, currency: '', feeRateBp, feeAmount, totalDue: budget + feeAmount };
}

@Injectable()
export class PaymentsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly settings: SettingsService,
    private readonly storage: StorageService,
    private readonly notifications: NotificationsService,
    private readonly brandLedger: BrandLedgerService,
    private readonly settlementsService: SettlementsService,
    private readonly chat: ChatService,
  ) {}

  /**
   * The fee and VAT rates for a campaign, resolved from the country its branches name.
   *
   * This is the one place a campaign's country becomes a rate. The country is the campaign's branches'
   * country (see `rates.ts`), and the fee falls back to the global setting while VAT does not.
   */
  async campaignRates(campaignId: string): Promise<ResolvedRates> {
    const codes = await this.db
      .select({ countryCode: schema.branches.countryCode })
      .from(schema.campaignBranches)
      .innerJoin(schema.branches, eq(schema.branches.id, schema.campaignBranches.branchId))
      .where(eq(schema.campaignBranches.campaignId, campaignId));
    const countryCode = singleCountry(codes.map((r) => r.countryCode));
    const [country] = countryCode
      ? await this.db
          .select({
            countryCode: schema.countries.code,
            feeRateBp: schema.countries.feeRateBp,
            taxRateBp: schema.countries.taxRateBp,
            vatEnabled: schema.countries.vatEnabled,
            giftFeeAmount: schema.countries.giftFeeAmount,
          })
          .from(schema.countries)
          .where(eq(schema.countries.code, countryCode))
      : [];
    const global = await this.settings.get('billing');
    return resolveRates(country ?? null, global.feeRateBp);
  }

  /**
   * Whether a campaign's responses are closed, which is what makes its cost final and the pay action
   * available.
   *
   * Ahmed settled the whole rule on 2026-12-12: the transition into payable is not an action. The pay
   * action opens as soon as every invitation has a final response, or when every invitation has passed
   * its expiry, whichever comes first - both are conditions on the same invitations, so they are one
   * predicate. Pressing pay then closes responses for good and freezes the cost into the payment row.
   */
  async responsesClosed(campaignId: string): Promise<{ closed: boolean; openUntil: Date | null; unanswered: number }> {
    const rows = await this.db
      .select({ status: schema.invitations.status, expiresAt: schema.invitations.expiresAt })
      .from(schema.invitations)
      // A late addition is paid by its own top-up and never holds the campaign's responses open.
      .where(and(eq(schema.invitations.campaignId, campaignId), eq(schema.invitations.lateAddition, false)));
    const now = Date.now();
    const answering = rows.filter((row) => !['COMPLETED', 'DECLINED', 'EXPIRED', 'CANCELED'].includes(row.status));
    const stillOpen = answering.filter((row) => !row.expiresAt || row.expiresAt.getTime() > now);
    const latestExpiry = rows
      .map((row) => row.expiresAt?.getTime() ?? null)
      .filter((at): at is number => at !== null)
      .sort((a, b) => b - a)[0];
    const everyoneAnswered = rows.length > 0 && answering.length === 0;
    // Both halves of the rule in one line: every invitation has a final response, or every invitation has
    // passed its expiry. Nothing to wait for also counts - a campaign with no invitations has no responses
    // coming, and its refusal should be the one about there being nothing to pay rather than this one.
    const closed = stillOpen.length === 0 || everyoneAnswered;
    return { closed, openUntil: latestExpiry ? new Date(latestExpiry) : null, unanswered: stillOpen.length };
  }

  /** The fee rate, or null when the platform has not set one. */
  private async feeRateBp(): Promise<number | null> {
    const billing = await this.settings.get('billing');
    return billing.feeRateBp;
  }

  private async campaign(campaignId: string, brand: BrandContext) {
    const [row] = await this.db
      .select()
      .from(schema.campaigns)
      .where(and(eq(schema.campaigns.id, campaignId), eq(schema.campaigns.brandId, brand.brandId)));
    if (!row) throw new NotFoundException('Campaign not found');
    return row;
  }

  /**
   * The influencer cost of a campaign: the agreed price of every invitation that reached an agreement,
   * added up. The rule is the settlement book's own - an approved counter-offer is the price, otherwise
   * the campaign's offer - reused rather than restated, so the two cannot disagree.
   */
  async influencerCost(campaignId: string) {
    const [campaign] = await this.db
      .select({ id: schema.campaigns.id, currency: schema.campaigns.currency, budget: schema.campaigns.budget })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, campaignId));
    if (!campaign) throw new NotFoundException('Campaign not found');
    const rows = await this.db
      .select({
        offerNet: schema.invitations.offerNet,
        proposedNet: schema.invitations.proposedNet,
        priceApprovedAt: schema.invitations.priceApprovedAt,
        status: schema.invitations.status,
      })
      .from(schema.invitations)
      // The campaign's own cost: late additions are priced by their top-up, so counting them here would
      // charge the same person twice once the top-up is approved.
      .where(and(eq(schema.invitations.campaignId, campaignId), eq(schema.invitations.lateAddition, false)));
    const agreed = rows
      .filter((row) => row.status === 'COMPLETED')
      .map((row) => agreedAmount(row))
      .filter((amount): amount is AgreedAmount => amount !== null);
    return {
      campaignId,
      currency: campaign.currency,
      agreedInvitations: agreed.length,
      pendingInvitations: rows.filter((row) => ['PENDING', 'PRICED', 'ACCEPTED'].includes(row.status)).length,
      // Everyone who agreed to take part, with or without an amount. A gift campaign's participants have
      // no amount, and they are still the set the fixed fee multiplies.
      completedInvitations: rows.filter((row) => row.status === 'COMPLETED').length,
      influencerCost: agreed.reduce((total, amount) => total + amount.amount, 0),
      budget: campaign.budget,
    };
  }

  /**
   * The cost as its lines: one per invitation that reached an agreement, with who and how much.
   *
   * The reviewer's job is checking a transfer, and a sum with no lines is a number they have to take on
   * faith. The total is summed from these lines and from nothing else, so the list and the figure cannot
   * disagree by a rounding or a status: there is one computation and the card shows both halves of it.
   */
  async costLines(campaignId: string) {
    const rows = await this.db
      .select({
        invitationId: schema.invitations.id,
        influencerId: schema.invitations.influencerId,
        displayName: schema.influencers.displayName,
        status: schema.invitations.status,
        offerNet: schema.invitations.offerNet,
        proposedNet: schema.invitations.proposedNet,
        priceApprovedAt: schema.invitations.priceApprovedAt,
      })
      .from(schema.invitations)
      .innerJoin(schema.influencers, eq(schema.influencers.id, schema.invitations.influencerId))
      .where(and(eq(schema.invitations.campaignId, campaignId), eq(schema.invitations.lateAddition, false)));
    return rows
      // Exactly the set the cost sums: an invitation that reached an agreement. Not everyone invited,
      // and not everyone who accepted - a decline or a still-open offer changes neither list nor total.
      .filter((row) => row.status === 'COMPLETED')
      .map((row) => {
        const agreed = agreedAmount(row);
        return {
          invitationId: row.invitationId,
          influencerId: row.influencerId,
          displayName: row.displayName,
          // A gift participant is on the list with no amount of her own: she is who the fixed fee is
          // charged for, and leaving her out would make the fee look unexplained.
          amount: agreed?.amount ?? 0,
          basis: agreed?.basis ?? ('GIFT' as const),
          invitationStatus: row.status,
        };
      })
      // Largest first, so a line that does not belong stands out at the top of the list rather than
      // hiding in invitation order.
      .sort((a, b) => b.amount - a.amount);
  }

  /**
   * What this campaign costs, as the reviewer's card reads it.
   *
   * Every figure is computed here, from the rows: the console draws numbers, it never adds or rounds
   * them. Two implementations of one total is how a reviewer approves a figure the platform never
   * charged. Once a receipt exists, its stored figures are what is reported, because that is what the
   * brand actually paid against; before that the read is a provisional quote at today's rates and says
   * so. `feeRateSource` says whether the country's own rate applied or the global fallback did, so the
   * card can explain the number instead of asserting it.
   */
  async costRead(campaignId: string) {
    const cost = await this.influencerCost(campaignId);
    const lines = await this.costLines(campaignId);
    // The one number the rest of the read is built on: the sum of the lines, not a second query.
    const lineTotal = lines.reduce((total, line) => total + line.amount, 0);
    const [campaign] = await this.db
      .select({ status: schema.campaigns.status, compensation: schema.campaigns.compensation })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, campaignId));
    if (!campaign) throw new NotFoundException('Campaign not found');
    const campaignCompensation = campaign.compensation;
    const rates = await this.campaignRates(campaignId);
    const [latest] = await this.db
      .select()
      .from(schema.campaignPayments)
      .where(and(eq(schema.campaignPayments.campaignId, campaignId), eq(schema.campaignPayments.kind, 'CAMPAIGN')))
      .orderBy(desc(schema.campaignPayments.submittedAt))
      .limit(1);

    const common = {
      campaignId,
      campaignStatus: campaign.status as CampaignStatusValue,
      // On the read in both branches, so it is there whether the figures are a provisional quote or the
      // ones stored on a receipt.
      compensation: campaignCompensation,
      currency: cost.currency,
      agreedInvitations: cost.agreedInvitations,
      pendingInvitations: cost.pendingInvitations,
      budget: cost.budget,
      influencerCost: lineTotal,
      // The sum of the lines, produced here rather than by the browser. It is the same computation as
      // `influencerCost` by construction, so a console comparing the two is checking that nothing was
      // lost in transport, not re-doing the arithmetic.
      linesTotal: lineTotal,
      lines,
    };

    if (latest) {
      // The stored rate is what the brand was charged. If a country's rate has moved since, the card is
      // told that the figure is the stored one rather than being handed today's rate beside yesterday's
      // total.
      const source: 'country' | 'global' | 'unset' | 'stored' =
        latest.feeRateBp === rates.feeRateBp ? rates.feeRateSource : 'stored';
      return {
        ...common,
        feeRateBp: latest.feeRateBp,
        feeRateSource: source,
        feeAmount: latest.serviceFee,
        vatRateBp: latest.vatRateBp,
        vatAmount: latest.vatAmount,
        totalDue: latest.amount,
        source: 'payment' as const,
        paymentId: latest.id,
      };
    }

    if (campaignCompensation === 'GIFT') {
      // The gift fee, or nothing at all: a country with no amount set has no total to show, and the card
      // says so rather than drawing a zero.
      const gift =
        rates.giftFeeAmount === null
          ? null
          : computeGiftCost({ participants: cost.completedInvitations, giftFeeAmount: rates.giftFeeAmount, vatRateBp: rates.vatRateBp });
      return {
        ...common,
        influencerCost: 0,
        feeRateBp: rates.feeRateBp,
        feeRateSource: rates.feeRateSource,
        feeAmount: gift?.serviceFee ?? null,
        vatRateBp: rates.vatRateBp,
        vatAmount: gift?.vatAmount ?? null,
        totalDue: gift?.totalDue ?? null,
        giftFeeAmount: rates.giftFeeAmount,
        giftParticipants: cost.completedInvitations,
        source: 'provisional' as const,
        paymentId: null,
      };
    }
    const feeOnly = computeCost({ influencerCost: cost.influencerCost, feeRateBp: rates.feeRateBp, vatAmount: null });
    const vatAmount = vatAmountFor(
      vatBase({ influencerCost: cost.influencerCost, serviceFee: feeOnly.serviceFee }),
      rates.vatRateBp,
    );
    const amounts = computeCost({ influencerCost: cost.influencerCost, feeRateBp: rates.feeRateBp, vatAmount });
    return {
      ...common,
      feeRateBp: rates.feeRateBp,
      feeRateSource: rates.feeRateSource,
      feeAmount: amounts.serviceFee,
      vatRateBp: rates.vatRateBp,
      vatAmount: amounts.vatAmount,
      totalDue: amounts.totalDue,
      source: 'provisional' as const,
      paymentId: null,
    };
  }

  /**
   * Record that a person checked the transfer actually landed.
   *
   * Separate from the approval on purpose: the check is one act and the decision is another, and the
   * approval refuses until this exists. Repeating the check is the same record, not an error - two
   * people looking at the same statement should not have to argue about who was first.
   */
  async verify(paymentId: string, adminUserId: string) {
    return this.db.transaction(async (tx) => {
      const [payment] = await tx
        .select()
        .from(schema.campaignPayments)
        .where(eq(schema.campaignPayments.id, paymentId));
      if (!payment) throw new NotFoundException('Payment not found');
      if (payment.status !== 'SUBMITTED') throw new ConflictException('This payment was already reviewed');
      if (payment.verifiedByUserId && payment.verifiedAt) return payment;
      const [updated] = await tx
        .update(schema.campaignPayments)
        .set({ verifiedByUserId: adminUserId, verifiedAt: new Date() })
        .where(eq(schema.campaignPayments.id, paymentId))
        .returning();
      await recordAudit(tx as unknown as Db, {
        scope: 'PLATFORM',
        actorUserId: adminUserId,
        action: 'PAYMENT_VERIFIED',
        subjectKind: 'CAMPAIGN_PAYMENT',
        subjectId: paymentId,
        from: { verifiedAt: null },
        to: { verifiedAt: updated.verifiedAt },
        metadata: { campaignId: payment.campaignId, amount: payment.amount, currency: payment.currency, reference: payment.reference },
      });
      return updated;
    });
  }

  /** What a brand owes for a campaign, plus where to transfer it, in one read. */
  /**
   * What this campaign costs, computed once, for both the screen and the payment row.
   *
   * The brand's summary and the receipt it submits must be the same arithmetic or the brand transfers one
   * number and the platform records another - the worst defect this path can carry. So this is the only
   * place the total is built, and `summary()` and `submit()` both read it.
   */
  private async priceCampaign(
    campaign: { id: string; budget: number | null; currency: string; compensation: string },
    // A top-up prices a different set of invitations with this same arithmetic: it hands in the cost of
    // that set instead of the campaign's own, and nothing else about the computation changes.
    costOverride?: { influencerCost: number; completedInvitations: number },
  ) {
    const rates = await this.campaignRates(campaign.id);
    const cost = costOverride ?? (await this.influencerCost(campaign.id));
    if (campaign.compensation === 'GIFT') {
      // The fixed fee per participating influencer, VAT on that fee alone, and no influencer cost at all:
      // the gift is her value and no money moves to her.
      const gift =
        rates.giftFeeAmount === null
          ? null
          : computeGiftCost({
              participants: cost.completedInvitations,
              giftFeeAmount: rates.giftFeeAmount,
              vatRateBp: rates.vatRateBp,
            });
      return {
        influencerCost: 0,
        // A gift campaign was not priced by the percentage, so it has no rate to show or to store.
        feeRateBp: null as number | null,
        feeRateSource: rates.feeRateSource,
        feeAmount: gift?.serviceFee ?? null,
        vatRateBp: rates.vatRateBp,
        vatAmount: gift?.vatAmount ?? null,
        totalDue: gift?.totalDue ?? null,
        giftFeeAmount: rates.giftFeeAmount,
        giftParticipants: cost.completedInvitations,
        budget: campaign.budget,
        currency: campaign.currency,
      };
    }
    if (rates.feeRateBp === null) {
      return {
        influencerCost: cost.influencerCost,
        feeRateBp: null as number | null,
        feeRateSource: rates.feeRateSource,
        feeAmount: null,
        vatRateBp: rates.vatRateBp,
        vatAmount: null,
        totalDue: null,
        giftFeeAmount: null,
        giftParticipants: 0,
        budget: campaign.budget,
        currency: campaign.currency,
      };
    }
    // The fee first, because VAT's base is a named function of the cost and that fee (see `vatBase`).
    const feeOnly = computeCost({ influencerCost: cost.influencerCost, feeRateBp: rates.feeRateBp, vatAmount: null });
    const vatAmount = vatAmountFor(vatBase({ influencerCost: cost.influencerCost, serviceFee: feeOnly.serviceFee }), rates.vatRateBp);
    const amounts = computeCost({ influencerCost: cost.influencerCost, feeRateBp: rates.feeRateBp, vatAmount });
    return {
      influencerCost: amounts.influencerCost,
      feeRateBp: rates.feeRateBp,
      feeRateSource: rates.feeRateSource,
      feeAmount: amounts.serviceFee,
      vatRateBp: rates.vatRateBp,
      vatAmount: amounts.vatAmount,
      totalDue: amounts.totalDue,
      giftFeeAmount: null,
      giftParticipants: 0,
      budget: campaign.budget,
      currency: campaign.currency,
    };
  }

  async summary(campaignId: string, brand: BrandContext) {
    const campaign = await this.campaign(campaignId, brand);
    const billing = await this.settings.get('billing');
    const [latest] = await this.db
      .select()
      .from(schema.campaignPayments)
      .where(and(eq(schema.campaignPayments.campaignId, campaignId), eq(schema.campaignPayments.kind, 'CAMPAIGN')))
      .orderBy(desc(schema.campaignPayments.submittedAt))
      .limit(1);
    // Two different questions live behind one endpoint, and the answer says which one it is.
    //
    // Before a receipt exists the campaign is asking what it owes, and the answer is today's quote from
    // `priceCampaign`. Once a receipt exists the question is what was charged, and the money fields are
    // the figures stored on that row - the brand was charged them, so a later change to the fee rate must
    // not rewrite them.
    //
    // The influencer's share is not one of those frozen figures. It comes from the agreements themselves
    // (`influencerCost`), because a payment row can predate them: a row written while no invitation had
    // completed stores 0, and quoting that 0 back would tell the portal an influencer who agreed 2,850 is
    // owed nothing. After payment the invitation set cannot move - submitting expires every open answer -
    // so reading it live cannot disagree with what was charged.
    // A rejected receipt is not money and not a charge: the brand has to be able to pay, so a rejection puts
    // the question back to "what do I owe". The rejected row still travels in `payment` so the portal can say
    // why the form is back, but it decides no figure - quoting its frozen split would show one number while
    // `submit()` charges another, and the two must be the same arithmetic.
    const reopen = latest === undefined || latest.status === 'REJECTED';
    const priced = reopen
      ? await this.priceCampaign(campaign)
      : {
          influencerCost: (await this.influencerCost(campaignId)).influencerCost,
          feeRateBp: latest.feeRateBp,
          feeRateSource: 'stored' as const,
          feeAmount: latest.serviceFee,
          vatRateBp: latest.vatRateBp,
          vatAmount: latest.vatAmount,
          totalDue: latest.amount,
        };
    const bankConfigured = Boolean(billing.bank.bankName && billing.bank.accountName && billing.bank.iban);
    return {
      campaignId,
      state: campaign.status as CampaignStatusValue,
      currency: campaign.currency,
      compensation: campaign.compensation,
      // Which question this answer is: the frozen figures of a receipt that stands, or today's quote. A
      // rejected receipt answers the quote again, because the brand has to be able to pay and the quote is
      // what `submit()` will charge.
      source: reopen ? ('provisional' as const) : ('payment' as const),
      budget: campaign.budget ?? 0,
      influencerCost: priced.influencerCost,
      feeRateBp: priced.feeRateBp,
      feeRateSource: priced.feeRateSource,
      feeAmount: priced.feeAmount,
      vatRateBp: priced.vatRateBp,
      vatAmount: priced.vatAmount,
      totalDue: priced.totalDue,
      giftFeeAmount: 'giftFeeAmount' in priced ? priced.giftFeeAmount : null,
      giftParticipants: 'giftParticipants' in priced ? priced.giftParticipants : 0,
      // A brand must never be shown an amount to transfer that a fee will later change, and a campaign
      // whose receipt is already in must never be offered the form again: `payable` means "a receipt can
      // be submitted now", not "a total exists". The form and `submit()` read the same rule, so a screen
      // that offers the form and an endpoint that answers 409 cannot happen.
      payable: billIsPayable({
        totalDue: priced.totalDue,
        bankConfigured,
        standingReceipt: !reopen,
        status: campaign.status,
      }),
      bank: bankConfigured ? billing.bank : null,
      payment: latest
        ? {
            id: latest.id,
            amount: latest.amount,
            currency: latest.currency,
            feeRateBp: latest.feeRateBp,
            status: latest.status,
            reference: latest.reference,
            submittedAt: latest.submittedAt,
            reviewedAt: latest.reviewedAt,
            reviewNote: latest.reviewNote,
          }
        : null,
    };
  }

  /** A brand submits its transfer receipt. The amount comes from the server's arithmetic. */
  async submit(campaignId: string, brand: BrandContext, userId: string, body: z.infer<typeof submitReceiptSchema>) {
    const campaign = await this.campaign(campaignId, brand);
    // One computation, the same one the brand's summary shows: the fee and VAT come from the country this
    // campaign's branches name, with the global rate only as the fallback.
    const billing = await this.settings.get('billing');
    if (!billing.bank.iban) throw new BadRequestException('The transfer account is not configured yet');
    // The cost is the agreed prices of the invitations, not the brief's budget: the brand pays for what
    // its influencers agreed to. The three figures are stored with the row, so the brand and the admin
    // read the same breakdown and a later change to the fee rate cannot rewrite what was charged.
    // The cost is only final once the responses are closed, so paying before that would charge a number
    // that is still moving. The refusal names when the window ends rather than only saying no.
    const window = await this.responsesClosed(campaignId);
    if (!window.closed) {
      throw new ConflictException({
        code: 'INVITATIONS_STILL_OPEN',
        message: 'This campaign can be paid once every invitation has passed its expiry',
        openUntil: window.openUntil,
        unanswered: window.unanswered,
      });
    }
    const cost = await this.influencerCost(campaignId);
    // A gift campaign owes the fee, not the influencer cost, so the cash refusal must not fire on it.
    if (cost.influencerCost === 0 && campaign.compensation !== 'GIFT') {
      throw new ConflictException('No influencer has agreed a price on this campaign, so there is nothing to pay');
    }
    // The same figures the summary showed the brand, because it is the same function.
    const amounts = await this.priceCampaign(campaign);
    if (campaign.compensation === 'GIFT' && amounts.giftFeeAmount === null) {
      throw new BadRequestException({
        code: 'GIFT_FEE_NOT_SET',
        message: 'This country has no gift fee set, so a gift campaign cannot be priced here',
      });
    }
    if (amounts.totalDue === null) throw new BadRequestException('The payment amount is not configured yet');

    const payment = await this.db.transaction(async (tx) => {
      // A brand may transfer while its campaign waits for approval and after the platform has taken
      // it: both mean money is outstanding. The old check demanded a transition into
      // AWAITING_PAYMENT, which refused the very state the payment page lists.
      // COLLECTING_RESPONSES is where the settled order pays from: the responses are closed and the cost
      // is final at the press. The other two are the legacy states a campaign can be paid from.
      // A campaign that is already running can still be paid for: the bill is owed either way, and refusing it
      // would leave a live campaign whose money can never be collected.
      if ((amounts.totalDue ?? 0) <= 0) {
        throw new ConflictException('This campaign has no bill, so there is nothing to pay');
      }
      // The draft exclusion, on the endpoint as well as the summary: a campaign that has not been submitted
      // cannot be paid, and saying so is better than a screen that offers a form this would refuse.
      if ((UNPAYABLE_STATES as readonly string[]).includes(campaign.status)) {
        throw new ConflictException({
          code: 'CAMPAIGN_NOT_SUBMITTED',
          message: 'You cannot pay for a campaign you have not submitted',
        });
      }
      // One standing receipt at a time, and a rejection is the only thing that reopens the door - which is
      // exactly what `payable` promises. Without this a brand could file a second transfer while the first
      // was still being checked, and two rows would both claim to be the payment for one campaign.
      const [standing] = await tx
        .select({ status: schema.campaignPayments.status })
        .from(schema.campaignPayments)
        .where(and(eq(schema.campaignPayments.campaignId, campaignId), eq(schema.campaignPayments.kind, 'CAMPAIGN')))
        .orderBy(desc(schema.campaignPayments.submittedAt))
        .limit(1);
      if (standing && standing.status !== 'REJECTED') {
        throw new ConflictException({
          code: 'RECEIPT_ALREADY_SUBMITTED',
          message: 'A receipt is already on file for this campaign, so there is nothing to submit',
        });
      }
      const [payment] = await tx
        .insert(schema.campaignPayments)
        .values({
          campaignId,
          amount: amounts.totalDue as number,
          budget: campaign.budget ?? 0,
          currency: campaign.currency,
          feeRateBp: amounts.feeRateBp,
          influencerCost: amounts.influencerCost,
          serviceFee: amounts.feeAmount,
          vatAmount: amounts.vatAmount,
          vatRateBp: amounts.vatRateBp,
          receiptKey: body.receiptKey,
          reference: body.reference ?? null,
          fundingSource: body.method,
          instapayAddress: body.method === 'INSTAPAY' ? (body.instapayAddress ?? null) : null,
          walletProvider: body.method === 'DIGITAL_WALLET' ? (body.walletProvider ?? null) : null,
          walletPhone: body.method === 'DIGITAL_WALLET' ? (body.walletPhone ?? null) : null,
          submittedByUserId: userId,
        })
        .returning();
      await tx
        .update(schema.campaigns)
        // Paid, and deliberately not running: the campaign waits for the one approval, which comes after
        // the platform has checked the transfer landed.
        .set({ status: 'PAID_AWAITING_VERIFICATION', updatedAt: new Date() })
        .where(eq(schema.campaigns.id, campaignId));
      // Paying closes responses for good: an invitation that had not answered by the press can no longer
      // change the cost, which is what makes the figure on this row the figure.
      await tx
        .update(schema.invitations)
        .set({ status: 'EXPIRED' })
        .where(
          and(
            eq(schema.invitations.campaignId, campaignId),
            // A late addition answers to its own top-up, not to this receipt: expiring it here would kill an
            // agreement the influencer already made.
            eq(schema.invitations.lateAddition, false),
            inArray(schema.invitations.status, ['PENDING', 'PRICED', 'ACCEPTED']),
          ),
        );
      // The brand's own act, so it is written under the brand's organization and readable by it: the
      // money path starts here, and "who said they had paid, when, and for how much" is the first
      // question anyone asks about it.
      const [organization] = await tx
        .select({ organizationId: schema.brands.organizationId })
        .from(schema.brands)
        .where(eq(schema.brands.id, brand.brandId));
      await recordAudit(tx as unknown as Db, {
        scope: 'BRAND',
        organizationId: organization?.organizationId ?? null,
        actorUserId: userId,
        action: 'PAYMENT_RECEIPT_SUBMITTED',
        subjectKind: 'CAMPAIGN_PAYMENT',
        subjectId: payment.id,
        from: { campaignStatus: campaign.status },
        to: { campaignStatus: 'AWAITING_PAYMENT', paymentStatus: payment.status },
        metadata: { campaignId, amount: payment.amount, currency: payment.currency, reference: payment.reference },
      });
      return payment;
    });
    // Written after the money is recorded, best effort: see NotificationsService.emit.
    // The receipt is recorded and committed, so the journal row cannot be allowed to turn that into a 500: the
    // brand would retry and be told a receipt is already on file, which reads as the platform losing their payment.
    try {
      await this.notifications.emit(this.db, await paymentSubmittedRows(this.db, campaignId, payment.id));
    } catch (err) {
      new Logger('Payments').error(`PAYMENT_NOTIFICATION_FAILED ${payment.id} :: ${(err as Error).message}`);
    }
    return payment;
  }

  /**
   * The step between a brand finishing its brief and it being billed: an admin accepts the campaign
   * into awaiting payment, or sends it back to draft. Nothing charges a brand before this runs.
   */
  async reviewSubmission(
    campaignId: string,
    adminUserId: string,
    decision: 'APPROVED' | 'REJECTED',
    note?: string | null,
  ) {
    const staged: StagedPush[] = [];
    const reviewed = await this.db.transaction(async (tx) => {
      const [campaign] = await tx.select().from(schema.campaigns).where(eq(schema.campaigns.id, campaignId));
      if (!campaign) throw new NotFoundException('Campaign not found');
      // Approving a campaign that was submitted under the old order sends its invitations, because that
      // approval no longer exists in the settled order: the brand's submit is what releases them now.
      const next: CampaignStatusValue = decision === 'APPROVED' ? 'COLLECTING_RESPONSES' : 'DRAFT';
      assertCampaignTransition(campaign.status as CampaignStatusValue, next);
      // The note the reviewer typed is the brand's only account of why its campaign came back, so it
      // is written with the decision rather than accepted and dropped. An approval clears whatever a
      // previous rejection said: the campaign has moved on and a stale reason beside it would lie.
      const [updated] = await tx
        .update(schema.campaigns)
        .set({ status: next, decisionReason: decision === 'REJECTED' ? (note ?? null) : null, updatedAt: new Date() })
        .where(eq(schema.campaigns.id, campaignId))
        .returning();
      if (decision === 'APPROVED') {
        staged.push(...(await releaseQueuedInvitees(tx as unknown as Db, campaignId, this.notifications)).staged);
      }
      // The audit row is the platform's record of having said it, in the same transaction as the
      // decision, so a note cannot exist without the decision that carried it.
      await recordAudit(tx as unknown as Db, {
        scope: 'PLATFORM',
        actorUserId: adminUserId,
        action: decision === 'APPROVED' ? 'CAMPAIGN_APPROVED' : 'CAMPAIGN_REJECTED',
        subjectKind: 'CAMPAIGN',
        subjectId: campaignId,
        from: { status: campaign.status },
        to: { status: next },
        metadata: { brandId: campaign.brandId, note: decision === 'REJECTED' ? (note ?? null) : null },
      });
      return { id: updated.id, status: updated.status, reviewedBy: adminUserId, decisionReason: updated.decisionReason };
    });
    await this.notifications.push(staged);
    return reviewed;
  }

  /** A link to the receipt itself, so an admin can look before deciding. */
  async receipt(id: string) {
    const [row] = await this.db
      .select({ receiptKey: schema.campaignPayments.receiptKey })
      .from(schema.campaignPayments)
      .where(eq(schema.campaignPayments.id, id));
    if (!row) throw new NotFoundException('Payment not found');
    // A campaign paid for out of the balance has no receipt at all, and that is a fact to say rather than a
    // link to nowhere.
    if (!row.receiptKey) throw new ConflictException({ code: 'PAYMENT_HAS_NO_RECEIPT', message: 'This payment was made from the brand balance, so there is no receipt to open' });
    const link = await this.storage.download(row.receiptKey);
    return { url: link.url, expiresAt: typeof link.expiresAt === 'number' ? link.expiresAt : null };
  }

  async queue(status?: string) {
    const where = status ? eq(schema.campaignPayments.status, status as 'SUBMITTED') : undefined;
    const rows = await this.db
      .select({
        id: schema.campaignPayments.id,
        campaignId: schema.campaignPayments.campaignId,
        campaignName: schema.campaigns.name,
        brandName: schema.brands.name,
        amount: schema.campaignPayments.amount,
        // The brief's budget is what the fee was charged on; the receipt's amount is budget plus fee.
        budget: schema.campaigns.budget,
        currency: schema.campaignPayments.currency,
        feeRateBp: schema.campaignPayments.feeRateBp,
        receiptKey: schema.campaignPayments.receiptKey,
        kind: schema.campaignPayments.kind,
        fundingSource: schema.campaignPayments.fundingSource,
        reference: schema.campaignPayments.reference,
        status: schema.campaignPayments.status,
        campaignStatus: schema.campaigns.status,
        submittedAt: schema.campaignPayments.submittedAt,
        reviewedAt: schema.campaignPayments.reviewedAt,
        reviewNote: schema.campaignPayments.reviewNote,
        verifiedAt: schema.campaignPayments.verifiedAt,
      })
      .from(schema.campaignPayments)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.campaignPayments.campaignId))
      .innerJoin(schema.brands, eq(schema.brands.id, schema.campaigns.brandId))
      .where(where)
      .orderBy(desc(schema.campaignPayments.submittedAt))
      .limit(QUEUE_LIMIT);
    // The list stops at QUEUE_LIMIT so the screen stays a screen; the count does not, so the number
    // beside it is the number of transfers in that state rather than the number of rows drawn.
    const [{ count }] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.campaignPayments)
      .where(where);
    return { items: rows.map((row) => ({ ...row, feeAmount: row.budget === null ? null : row.amount - row.budget })), total: count, limit: QUEUE_LIMIT };
  }

  /**
   * One transfer, with everything an admin needs to decide on it in the answer itself: the amount and
   * its currency, the state, and the campaign it belongs to. The queue row already carries most of it,
   * but a decision made from a list cell is a decision made without the thing being decided, so the
   * detail read names the campaign, its brand and its organization, and who submitted and reviewed it.
   */
  async detail(paymentId: string) {
    const [row] = await this.db
      .select({
        id: schema.campaignPayments.id,
        amount: schema.campaignPayments.amount,
        currency: schema.campaignPayments.currency,
        status: schema.campaignPayments.status,
        feeRateBp: schema.campaignPayments.feeRateBp,
        reference: schema.campaignPayments.reference,
        receiptKey: schema.campaignPayments.receiptKey,
        kind: schema.campaignPayments.kind,
        fundingSource: schema.campaignPayments.fundingSource,
        // The three facts that let an admin match the receipt to a statement. They travel with the payment
        // rather than behind a second read, because checking the transfer is the whole job of this screen.
        instapayAddress: schema.campaignPayments.instapayAddress,
        walletProvider: schema.campaignPayments.walletProvider,
        walletPhone: schema.campaignPayments.walletPhone,
        submittedAt: schema.campaignPayments.submittedAt,
        reviewedAt: schema.campaignPayments.reviewedAt,
        reviewNote: schema.campaignPayments.reviewNote,
        verifiedAt: schema.campaignPayments.verifiedAt,
        campaignId: schema.campaigns.id,
        campaignName: schema.campaigns.name,
        campaignStatus: schema.campaigns.status,
        // The brief's budget and its own currency: the fee was charged on the budget, and the payment's
        // currency is the one that was actually transferred. Both travel, and neither is converted.
        budget: schema.campaigns.budget,
        campaignCurrency: schema.campaigns.currency,
        brandId: schema.brands.id,
        brandName: schema.brands.name,
        organizationId: schema.organizations.id,
        organizationName: schema.organizations.name,
      })
      .from(schema.campaignPayments)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.campaignPayments.campaignId))
      .innerJoin(schema.brands, eq(schema.brands.id, schema.campaigns.brandId))
      .innerJoin(schema.organizations, eq(schema.organizations.id, schema.brands.organizationId))
      .where(eq(schema.campaignPayments.id, paymentId));
    if (!row) throw new NotFoundException('Payment not found');

    const [payment] = await this.db
      .select({ submittedByUserId: schema.campaignPayments.submittedByUserId, reviewedByUserId: schema.campaignPayments.reviewedByUserId })
      .from(schema.campaignPayments)
      .where(eq(schema.campaignPayments.id, paymentId));

    const ids = [payment.submittedByUserId, payment.reviewedByUserId].filter((id): id is string => Boolean(id));
    const named = ids.length
      ? await this.db
          .select({ id: schema.users.id, fullName: schema.users.fullName })
          .from(schema.users)
          .where(inArray(schema.users.id, ids))
      : [];
    const nameOf = new Map(named.map((user) => [user.id, user.fullName]));

    return {
      ...row,
      feeAmount: row.budget === null ? null : row.amount - row.budget,
      submittedBy: { id: payment.submittedByUserId, name: nameOf.get(payment.submittedByUserId) ?? null },
      reviewedBy: payment.reviewedByUserId
        ? { id: payment.reviewedByUserId, name: nameOf.get(payment.reviewedByUserId) ?? null }
        : null,
    };
  }

  /**
   * The payment for one campaign, for the console's campaign page, or a null that says "not paid".
   *
   * Null rather than an empty list, and null rather than a 404: a 404 is also what a wrong campaign id
   * returns, so the caller could not tell "this campaign has not been paid" from "this campaign does
   * not exist". The campaign is looked up first, so a missing campaign is still a 404 and a campaign
   * with no payment is a 200 that says so in one word.
   */
  async forCampaign(campaignId: string) {
    const [campaign] = await this.db
      .select({ id: schema.campaigns.id, status: schema.campaigns.status })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, campaignId));
    if (!campaign) throw new NotFoundException('Campaign not found');
    const [latest] = await this.db
      .select({ id: schema.campaignPayments.id })
      .from(schema.campaignPayments)
      .where(and(eq(schema.campaignPayments.campaignId, campaignId), eq(schema.campaignPayments.kind, 'CAMPAIGN')))
      .orderBy(desc(schema.campaignPayments.submittedAt))
      .limit(1);
    return {
      campaignId,
      campaignStatus: campaign.status,
      payment: latest ? await this.detail(latest.id) : null,
    };
  }

  /** Approval is the only path from a paid campaign to an active one, and it is one transaction. */

  /**
   * Pay for a campaign out of the brand's own balance.
   *
   * The money is already with the platform, so there is no receipt and no bank verification to wait for:
   * the balance is debited and the campaign is paid in one transaction, and the wallet records the spend
   * with its own audit entry like every other movement. What it does not skip is the price: the total is the
   * same computed total the transfer path charges, and a balance that cannot cover it is refused rather
   * than part-paid.
   */
  async payFromBalance(campaignId: string, brand: BrandContext, userId: string) {
    const [campaign] = await this.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, campaignId));
    if (!campaign || campaign.brandId !== brand.brandId) throw new NotFoundException('Campaign not found');
    const cost = await this.costRead(campaignId);
    if (cost.source === 'payment') {
      throw new ConflictException({ code: 'CAMPAIGN_ALREADY_PAID', message: 'This campaign already has a payment recorded against it', paymentId: cost.paymentId });
    }
    if (cost.totalDue === null) {
      throw new ConflictException({
        code: 'CAMPAIGN_HAS_NO_TOTAL',
        message: 'This campaign has no total to charge yet: its fee or its VAT rate is not set for its country',
      });
    }
    const staged: StagedPush[] = [];
    const paid = await this.db.transaction(async (tx) => {
      // The brand row is the lock, so two payments made at the same moment cannot both read the same
      // balance and both pass the check.
      const [locked] = await tx.select({ id: schema.brands.id }).from(schema.brands).where(eq(schema.brands.id, brand.brandId)).for('update');
      if (!locked) throw new NotFoundException('Brand not found');
      const figures = await this.brandLedger.figures(tx as unknown as Db, brand.brandId);
      const available = figures.find((figure) => figure.currency === cost.currency)?.available ?? 0;
      if (cost.totalDue! > available) {
        throw new ConflictException({
          code: 'BRAND_BALANCE_SHORT',
          message: `The brand's ${cost.currency} balance is ${available} and this campaign costs ${cost.totalDue}`,
          available,
          totalDue: cost.totalDue,
          currency: cost.currency,
        });
      }
      const next: CampaignStatusValue = 'ACTIVE';
      assertCampaignTransition(campaign.status as CampaignStatusValue, next);
      const [payment] = await tx
        .insert(schema.campaignPayments)
        .values({
          campaignId,
          amount: cost.totalDue!,
          // The influencer cost is what the budget column means on this platform, and the release nets
          // against it, so it is stored from the lines rather than left null.
          budget: cost.influencerCost,
          currency: cost.currency,
          feeRateBp: cost.feeRateBp,
          influencerCost: cost.influencerCost,
          serviceFee: cost.feeAmount,
          vatAmount: cost.vatAmount,
          vatRateBp: cost.vatRateBp,
          // No receipt: nothing was transferred. The row says so by carrying no key rather than a made-up one.
          receiptKey: null,
          fundingSource: 'BALANCE',
          status: 'APPROVED',
          submittedByUserId: userId,
          verifiedByUserId: userId,
          verifiedAt: new Date(),
          reviewedByUserId: userId,
          reviewedAt: new Date(),
          reviewNote: null,
        })
        .returning();
      // Money out of the balance, and the campaign paid for: one ledger row, no transfer row, because no
      // money arrived from a bank for this one.
      await this.brandLedger.debitSpend(tx as unknown as Db, {
        brandId: brand.brandId,
        currency: cost.currency,
        amount: cost.totalDue!,
        campaignId,
        paymentId: payment.id,
        reason: 'دفع حملة من رصيد البراند',
      });
      await tx.update(schema.campaigns).set({ status: next, updatedAt: new Date() }).where(eq(schema.campaigns.id, campaignId));
      await recordAudit(tx as unknown as Db, {
        scope: 'PLATFORM',
        actorUserId: userId,
        action: 'PAYMENT_APPROVED',
        subjectKind: 'CAMPAIGN_PAYMENT',
        subjectId: payment.id,
        from: { campaignStatus: campaign.status, balanceAvailable: available },
        to: { campaignStatus: next, amount: cost.totalDue, currency: cost.currency, fundingSource: 'BALANCE' },
        metadata: { campaignId, paidFromBalance: true, balanceAfter: available - cost.totalDue! },
      });
      const released = await releaseQueuedInvitees(tx as unknown as Db, campaignId, this.notifications);
      staged.push(...released.staged);
      return { ...payment, derivedVisitWindows: released.derivedVisitWindows, balanceAfter: available - cost.totalDue! };
    });
    await this.notifications.push(staged);
    return paid;
  }

  /**
   * The late additions a top-up would pay for: agreed by the influencer, not yet covered by any top-up.
   * Rows already attached to a payment in review are not listed again, so a second top-up cannot claim them.
   */
  private async unpaidLateRows(exec: Db, campaignId: string) {
    return exec
      .select({
        id: schema.invitations.id,
        influencerId: schema.invitations.influencerId,
        displayName: schema.influencers.displayName,
        offerNet: schema.invitations.offerNet,
        proposedNet: schema.invitations.proposedNet,
        priceApprovedAt: schema.invitations.priceApprovedAt,
      })
      .from(schema.invitations)
      .innerJoin(schema.influencers, eq(schema.influencers.id, schema.invitations.influencerId))
      .where(
        and(
          eq(schema.invitations.campaignId, campaignId),
          eq(schema.invitations.lateAddition, true),
          eq(schema.invitations.status, 'ACCEPTED'),
          isNull(schema.invitations.topupPaymentId),
        ),
      );
  }

  /** The figures a top-up for these rows carries: the same arithmetic as the campaign's own payment. */
  private async priceTopup(
    campaign: { id: string; budget: number | null; currency: string; compensation: string },
    rows: Array<{ offerNet: number | null; proposedNet: number | null; priceApprovedAt: Date | null }>,
  ) {
    const amounts = rows.map((row) => agreedAmount(row));
    // A cash campaign whose late row carries no amount cannot be priced: charging zero for her would be
    // a decision nobody made, and the settlement that follows would owe her nothing.
    if (campaign.compensation !== 'GIFT' && amounts.some((amount) => amount === null)) {
      throw new ConflictException({
        code: 'LATE_ROW_HAS_NO_PRICE',
        message: 'A participant added late has no agreed amount, so there is nothing to charge for',
      });
    }
    const influencerCost = amounts.reduce((total, amount) => total + (amount?.amount ?? 0), 0);
    const priced = await this.priceCampaign(campaign, { influencerCost, completedInvitations: rows.length });
    if (campaign.compensation === 'GIFT' && priced.giftFeeAmount === null) {
      throw new BadRequestException({
        code: 'GIFT_FEE_NOT_SET',
        message: 'This country has no gift fee set, so a gift campaign cannot be priced here',
      });
    }
    if (priced.totalDue === null) throw new BadRequestException('The payment amount is not configured yet');
    return { ...priced, influencerCost };
  }

  /** What a top-up for this campaign's unpaid late additions would cost, as the brand reads it. */
  async topupQuote(campaignId: string, brand: BrandContext) {
    const campaign = await this.campaign(campaignId, brand);
    const rows = await this.unpaidLateRows(this.db, campaignId);
    if (rows.length === 0) return { campaignId, rows: [], totalDue: null, currency: campaign.currency };
    const priced = await this.priceTopup(campaign, rows);
    return {
      campaignId,
      currency: campaign.currency,
      rows: rows.map((row) => ({ invitationId: row.id, influencerId: row.influencerId, displayName: row.displayName })),
      influencerCost: priced.influencerCost,
      feeRateBp: priced.feeRateBp,
      feeAmount: priced.feeAmount,
      vatRateBp: priced.vatRateBp,
      vatAmount: priced.vatAmount,
      totalDue: priced.totalDue,
    };
  }

  /**
   * File a top-up for the campaign's agreed late additions, from a transfer receipt or from the brand balance.
   *
   * Nothing is charged here and nothing is completed. The row is SUBMITTED and the invitations are only
   * attached to it; money moves, and the agreements complete, in the one transaction of `reviewTopup`. A
   * balance-funded top-up waits for the platform exactly as a transfer does, as the decision says.
   */
  async submitTopup(
    campaignId: string,
    brand: BrandContext,
    userId: string,
    funding:
      | { source: 'TRANSFER' | 'INSTAPAY' | 'DIGITAL_WALLET'; receiptKey: string; reference?: string }
      | { source: 'BALANCE' },
  ) {
    const campaign = await this.campaign(campaignId, brand);
    if (!['ACTIVE', 'AWAITING_PAYMENT'].includes(campaign.status)) {
      throw new ConflictException({ code: 'CAMPAIGN_NOT_PAYABLE', message: 'This campaign cannot take a top-up in its current state' });
    }
    // Priced before the transaction opens: the pricing reads rates and settings through the shared handle, which
    // a transaction must not be waiting on. The rows priced are the rows attached below, and the attach refuses
    // if any of them is no longer agreed and unpaid, so a price can never be written for a different set.
    const rows = await this.unpaidLateRows(this.db, campaignId);
    if (rows.length === 0) {
      throw new ConflictException({ code: 'NO_LATE_ADDITIONS_TO_PAY', message: 'No participant added late has agreed and is waiting to be paid for' });
    }
    const priced = await this.priceTopup(campaign, rows);
    const payment = await this.db.transaction(async (tx) => {
      // The campaign row serialises two top-ups filed at the same moment: both would otherwise read the same
      // unpaid rows and both claim them.
      await tx.select({ id: schema.campaigns.id }).from(schema.campaigns).where(eq(schema.campaigns.id, campaignId)).for('update');
      const [standing] = await tx
        .select({ id: schema.campaignPayments.id })
        .from(schema.campaignPayments)
        .where(
          and(
            eq(schema.campaignPayments.campaignId, campaignId),
            eq(schema.campaignPayments.kind, 'TOPUP'),
            eq(schema.campaignPayments.status, 'SUBMITTED'),
          ),
        )
        .limit(1);
      if (standing) {
        throw new ConflictException({ code: 'TOPUP_ALREADY_SUBMITTED', message: 'A top-up for this campaign is already waiting for review' });
      }
      if (funding.source === 'BALANCE') {
        const figures = await this.brandLedger.figures(tx as unknown as Db, brand.brandId);
        const available = figures.find((figure) => figure.currency === campaign.currency)?.available ?? 0;
        if (priced.totalDue! > available) {
          throw new ConflictException({
            code: 'BRAND_BALANCE_SHORT',
            message: `The brand's ${campaign.currency} balance is ${available} and this top-up costs ${priced.totalDue}`,
            available,
            totalDue: priced.totalDue,
            currency: campaign.currency,
          });
        }
      }
      const [row] = await tx
        .insert(schema.campaignPayments)
        .values({
          campaignId,
          kind: 'TOPUP',
          amount: priced.totalDue as number,
          budget: priced.influencerCost,
          currency: campaign.currency,
          feeRateBp: priced.feeRateBp,
          influencerCost: priced.influencerCost,
          serviceFee: priced.feeAmount,
          vatAmount: priced.vatAmount,
          vatRateBp: priced.vatRateBp,
          receiptKey: funding.source === 'TRANSFER' ? funding.receiptKey : null,
          reference: funding.source === 'TRANSFER' ? (funding.reference ?? null) : null,
          fundingSource: funding.source,
          submittedByUserId: userId,
        })
        .returning();
      const attached = await tx
        .update(schema.invitations)
        .set({ topupPaymentId: row.id, updatedAt: new Date() })
        .where(
          and(
            inArray(schema.invitations.id, rows.map((r) => r.id)),
            eq(schema.invitations.status, 'ACCEPTED'),
            isNull(schema.invitations.topupPaymentId),
          ),
        )
        .returning({ id: schema.invitations.id });
      if (attached.length !== rows.length) {
        throw new ConflictException({ code: 'LATE_ROWS_CHANGED', message: 'The participants changed while the top-up was being filed, so nothing was filed' });
      }
      await recordAudit(tx as unknown as Db, {
        scope: 'PLATFORM',
        actorUserId: userId,
        action: 'PAYMENT_TOPUP_SUBMITTED',
        subjectKind: 'CAMPAIGN_PAYMENT',
        subjectId: row.id,
        from: { campaignStatus: campaign.status },
        to: { paymentStatus: row.status, amount: row.amount, currency: row.currency, fundingSource: funding.source },
        metadata: { campaignId, invitationIds: rows.map((r) => r.id) },
      });
      return row;
    });
    // Same rule as the review below: the top-up is filed and committed, so a failed journal row is logged rather
    // than turned into a 500 that reads as "nothing was filed".
    try {
      await this.notifications.emit(this.db, await paymentSubmittedRows(this.db, campaignId, payment.id));
    } catch (err) {
      new Logger('Payments').error(`TOPUP_NOTIFICATION_FAILED ${payment.id} :: ${(err as Error).message}`);
    }
    return payment;
  }

  /**
   * Decide a top-up. One transaction, and the order inside it is the whole point.
   *
   * Approve: the payment is approved, the money moves, every covered agreement completes and its settlement
   * accrues, all together or none. So the two states this path exists to rule out cannot be reached: the brand
   * charged with no completed invitation, and a settlement accrued for money nobody took.
   *
   * Reject: the payment is closed and the invitations are detached from it. They go back to "agreed, unpaid"
   * rather than being cancelled, because the influencer did agree, and the brand can file again.
   */
  private async reviewTopup(paymentId: string, adminUserId: string, decision: 'APPROVED' | 'REJECTED', note?: string) {
    const decided = await this.db.transaction(async (tx) => {
      const [payment] = await tx.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.id, paymentId)).for('update');
      if (!payment) throw new NotFoundException('Payment not found');
      if (payment.status !== 'SUBMITTED') throw new ConflictException('This payment was already reviewed');
      const [campaign] = await tx.select().from(schema.campaigns).where(eq(schema.campaigns.id, payment.campaignId));
      if (!campaign) throw new NotFoundException('Campaign not found');
      const covered = await tx
        .select()
        .from(schema.invitations)
        .where(eq(schema.invitations.topupPaymentId, paymentId))
        .for('update');

      if (decision === 'REJECTED') {
        const [updated] = await tx
          .update(schema.campaignPayments)
          .set({ status: 'REJECTED', reviewedByUserId: adminUserId, reviewedAt: new Date(), reviewNote: note ?? null })
          .where(eq(schema.campaignPayments.id, paymentId))
          .returning();
        await tx
          .update(schema.invitations)
          .set({ topupPaymentId: null, updatedAt: new Date() })
          .where(and(eq(schema.invitations.topupPaymentId, paymentId), eq(schema.invitations.status, 'ACCEPTED')));
        await recordAudit(tx as unknown as Db, {
          scope: 'PLATFORM',
          actorUserId: adminUserId,
          action: 'PAYMENT_REJECTED',
          subjectKind: 'CAMPAIGN_PAYMENT',
          subjectId: paymentId,
          from: { paymentStatus: payment.status },
          to: { paymentStatus: 'REJECTED' },
          metadata: { campaignId: payment.campaignId, kind: 'TOPUP', amount: payment.amount, currency: payment.currency, note: note ?? null, invitationIds: covered.map((r) => r.id) },
        });
        return updated;
      }

      // Approval from here on.
      if (payment.fundingSource === 'TRANSFER' && (!payment.verifiedByUserId || !payment.verifiedAt)) {
        throw new ConflictException('The transfer has not been verified yet, so it cannot be approved');
      }
      if (!['ACTIVE', 'AWAITING_PAYMENT'].includes(campaign.status)) {
        throw new ConflictException({
          code: 'CAMPAIGN_NOT_PAYABLE',
          message: 'The campaign is no longer running or waiting for payment, so this top-up cannot be approved; reject it instead',
        });
      }
      if (covered.length === 0 || covered.some((row) => row.status !== 'ACCEPTED' || !row.lateAddition)) {
        throw new ConflictException({ code: 'LATE_ROWS_CHANGED', message: 'The participants this top-up covers are no longer agreed and unpaid; reject it instead' });
      }
      // The quote must still be the cost of exactly these agreements: a price that moved after filing would
      // otherwise be approved against a total it no longer matches.
      const cost = covered.reduce((total, row) => total + (agreedAmount(row)?.amount ?? 0), 0);
      if (campaign.compensation !== 'GIFT' && cost !== payment.influencerCost) {
        throw new ConflictException({ code: 'TOPUP_OUT_OF_DATE', message: 'The agreed amounts changed after this top-up was filed; reject it so the brand can file again' });
      }

      const [updated] = await tx
        .update(schema.campaignPayments)
        .set({ status: 'APPROVED', reviewedByUserId: adminUserId, reviewedAt: new Date(), reviewNote: note ?? null })
        .where(eq(schema.campaignPayments.id, paymentId))
        .returning();
      // The brand row is the lock, as in payFromBalance: two approvals cannot both read one balance.
      const [locked] = await tx.select({ id: schema.brands.id }).from(schema.brands).where(eq(schema.brands.id, campaign.brandId)).for('update');
      if (!locked) throw new NotFoundException('Brand not found');
      if (payment.fundingSource === 'TRANSFER') {
        await this.brandLedger.creditTransfer(tx as unknown as Db, {
          brandId: campaign.brandId,
          currency: payment.currency,
          amount: payment.amount,
          campaignId: payment.campaignId,
          paymentId,
          reason: 'تحويل بنكي معتمد لإضافة مؤثرين إلى الحملة',
          externalRef: payment.reference,
          actorUserId: adminUserId,
        });
      } else {
        const figures = await this.brandLedger.figures(tx as unknown as Db, campaign.brandId);
        const available = figures.find((figure) => figure.currency === payment.currency)?.available ?? 0;
        if (payment.amount > available) {
          throw new ConflictException({
            code: 'BRAND_BALANCE_SHORT',
            message: `The brand's ${payment.currency} balance is ${available} and this top-up costs ${payment.amount}`,
            available,
            totalDue: payment.amount,
            currency: payment.currency,
          });
        }
      }
      await this.brandLedger.debitSpend(tx as unknown as Db, {
        brandId: campaign.brandId,
        currency: payment.currency,
        amount: payment.amount,
        campaignId: payment.campaignId,
        paymentId,
        reason: 'دفع إضافة مؤثرين من رصيد البراند',
      });
      // The agreements complete here and only here, each with its settlement and its thread, so a completed
      // late row always has money behind it.
      for (const row of covered) {
        const [done] = await tx
          .update(schema.invitations)
          .set({ status: 'COMPLETED', acceptedAt: sql`coalesce(${schema.invitations.acceptedAt}, now())`, updatedAt: new Date() })
          .where(and(eq(schema.invitations.id, row.id), eq(schema.invitations.status, 'ACCEPTED')))
          .returning();
        if (!done) throw new ConflictException({ code: 'LATE_ROWS_CHANGED', message: 'A participant changed while the top-up was being approved' });
        await this.settlementsService.accrue(tx as never, row.id);
        await this.chat.ensureBrandInfluencerThread(
          { brandId: campaign.brandId, influencerId: row.influencerId, createdByUserId: payment.submittedByUserId },
          tx as never,
        );
        await recordAudit(tx as unknown as Db, {
          scope: 'PLATFORM',
          actorUserId: adminUserId,
          action: 'INVITATION_ACCEPTED',
          subjectKind: 'INVITATION',
          subjectId: row.id,
          from: { status: 'ACCEPTED' },
          to: { status: 'COMPLETED', agreedNet: row.proposedNet ?? row.offerNet },
          metadata: { campaignId: payment.campaignId, topupPaymentId: paymentId },
        });
      }
      await recordAudit(tx as unknown as Db, {
        scope: 'PLATFORM',
        actorUserId: adminUserId,
        action: 'PAYMENT_APPROVED',
        subjectKind: 'CAMPAIGN_PAYMENT',
        subjectId: paymentId,
        from: { paymentStatus: payment.status, campaignStatus: campaign.status },
        to: { paymentStatus: 'APPROVED', campaignStatus: campaign.status },
        metadata: { campaignId: payment.campaignId, kind: 'TOPUP', amount: payment.amount, currency: payment.currency, fundingSource: payment.fundingSource, invitationIds: covered.map((r) => r.id) },
      });
      return updated;
    });
    // After the commit, and it must not be able to undo it: the money has moved and the agreements are complete, so
    // a failed journal row is logged and the admin gets the answer they earned. A 500 here would send them to a
    // retry that reads "this payment was already reviewed", which is a worse answer than a missing bell.
    try {
      await this.notifications.emit(this.db, await paymentReviewedRows(this.db, paymentId, decision, note ?? null));
    } catch (err) {
      new Logger('Payments').error(`TOPUP_NOTIFICATION_FAILED ${paymentId} :: ${(err as Error).message}`);
    }
    return decided;
  }

  async review(paymentId: string, adminUserId: string, decision: 'APPROVED' | 'REJECTED', note?: string) {
    // A top-up is decided by its own path: it never moves the campaign's state, and it completes the late
    // agreements it covers. Everything below is the campaign payment's review, unchanged.
    const [kindRow] = await this.db.select({ kind: schema.campaignPayments.kind }).from(schema.campaignPayments).where(eq(schema.campaignPayments.id, paymentId));
    if (kindRow?.kind === 'TOPUP') return this.reviewTopup(paymentId, adminUserId, decision, note);
    const staged: StagedPush[] = [];
    const decided = await this.db.transaction(async (tx) => {
      const [payment] = await tx
        .select()
        .from(schema.campaignPayments)
        .where(eq(schema.campaignPayments.id, paymentId));
      if (!payment) throw new NotFoundException('Payment not found');
      if (payment.status !== 'SUBMITTED') throw new ConflictException('This payment was already reviewed');
      // The review exists to confirm the transfer landed, so an approval without that check is the thing
      // this refuses. A missing verification is not a pass, and a console that only hides the button is a
      // guard any other caller walks past.
      if (decision === 'APPROVED' && (!payment.verifiedByUserId || !payment.verifiedAt)) {
        throw new ConflictException('The transfer has not been verified yet, so it cannot be approved');
      }
      const [campaign] = await tx.select().from(schema.campaigns).where(eq(schema.campaigns.id, payment.campaignId));
      if (!campaign) throw new NotFoundException('Campaign not found');
      // A rejected receipt leaves the cost owed, so the campaign goes back to awaiting payment rather
      // than to draft. The old AWAITING_PAYMENT -> DRAFT path stays for the rows written under the order
      // where a receipt was the last thing before going live.
      const next: CampaignStatusValue =
        decision === 'APPROVED' ? 'ACTIVE' : campaign.status === 'PAID_AWAITING_VERIFICATION' ? 'AWAITING_PAYMENT' : 'DRAFT';
      assertCampaignTransition(campaign.status as CampaignStatusValue, next);
      const [updated] = await tx
        .update(schema.campaignPayments)
        .set({ status: decision, reviewedByUserId: adminUserId, reviewedAt: new Date(), reviewNote: note ?? null })
        .where(eq(schema.campaignPayments.id, paymentId))
        .returning();
      await tx.update(schema.campaigns).set({ status: next, updatedAt: new Date() }).where(eq(schema.campaigns.id, payment.campaignId));
      // Money decided: the row says who decided it, what the campaign moved to as a result, and how
      // much it was for.
      await recordAudit(tx as unknown as Db, {
        scope: 'PLATFORM',
        actorUserId: adminUserId,
        action: decision === 'APPROVED' ? 'PAYMENT_APPROVED' : 'PAYMENT_REJECTED',
        subjectKind: 'CAMPAIGN_PAYMENT',
        subjectId: paymentId,
        from: { paymentStatus: payment.status, campaignStatus: campaign.status },
        to: { paymentStatus: decision, campaignStatus: next },
        metadata: { campaignId: payment.campaignId, amount: payment.amount, currency: payment.currency, note: note ?? null },
      });
      if (decision === 'APPROVED') {
        // The brand's money enters its wallet and leaves it again in the same breath: the transfer is what
        // put it there, and this campaign is what it was for. Both rows, because a transfer alone would
        // show the brand a balance it could spend while it is already spoken for.
        await this.brandLedger.creditTransfer(tx as unknown as Db, {
          brandId: campaign.brandId,
          currency: payment.currency,
          amount: payment.amount,
          campaignId: payment.campaignId,
          paymentId,
          reason: 'تحويل بنكي معتمد لصالح الحملة',
          externalRef: payment.reference,
          actorUserId: adminUserId,
        });
        await this.brandLedger.debitSpend(tx as unknown as Db, {
          brandId: campaign.brandId,
          currency: payment.currency,
          amount: payment.amount,
          campaignId: payment.campaignId,
          paymentId,
          reason: 'دفع حملة من رصيد البراند',
        });
      }
      // Approval is the path that makes a paid campaign live, so it is also where the wizard's queued
      // selection becomes real invitations: the two happen in one transaction or neither happens.
      // Going live derives visit windows for any branch that has none, and refuses when a branch
      // prints visit hours it cannot turn into a window. Both happen inside this transaction, so a
      // campaign cannot end up live with a calendar nobody can book.
      const released =
        next === 'ACTIVE' ? await releaseQueuedInvitees(tx as unknown as Db, payment.campaignId, this.notifications) : null;
      if (released) staged.push(...released.staged);
      return { ...updated, derivedVisitWindows: released?.derivedVisitWindows ?? [] };
    });
    // Committed, so the invitations can be pushed; the review row itself is written outside a
    // transaction and pushes itself. `push` never throws by design; the emit below is the one that reads
    // before it writes, so it is the one that needs the guard.
    await this.notifications.push(staged);
    try {
      await this.notifications.emit(this.db, await paymentReviewedRows(this.db, paymentId, decision, note ?? null));
    } catch (err) {
      new Logger('Payments').error(`PAYMENT_NOTIFICATION_FAILED ${paymentId} :: ${(err as Error).message}`);
    }
    return decided;
  }
}
