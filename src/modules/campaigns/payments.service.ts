import { resolveRates, singleCountry, type ResolvedRates } from './rates.js';
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { BrandContext } from '../../common/auth.types.js';
import { DB, schema, type Db } from '../../db/db.js';
import { releaseQueuedInvitees } from './campaigns.service.js';
import { agreedAmount, type AgreedAmount } from './settlements.service.js';
import { SettingsService } from '../platform/settings.service.js';
import { StorageService } from '../storage/storage.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { paymentReviewedRows, paymentSubmittedRows } from '../notifications/emitters.js';
import { assertCampaignTransition, type CampaignStatusValue } from './state.js';
import { recordAudit } from '../platform/audit.service.js';

/** How many transfers the queue draws at once. The total is counted separately and is not capped. */
export const QUEUE_LIMIT = 200;

export const submitReceiptSchema = z.object({
  // The receipt itself goes up through the existing presigned-upload path; this is its key.
  receiptKey: z.string().min(1),
  reference: z.string().max(120).optional(),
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
          })
          .from(schema.countries)
          .where(eq(schema.countries.code, countryCode))
      : [];
    const global = await this.settings.get('billing');
    return resolveRates(country ?? null, global.feeRateBp);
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
      .where(eq(schema.invitations.campaignId, campaignId));
    const agreed = rows
      .filter((row) => row.status === 'COMPLETED')
      .map((row) => agreedAmount(row))
      .filter((amount): amount is AgreedAmount => amount !== null);
    return {
      campaignId,
      currency: campaign.currency,
      agreedInvitations: agreed.length,
      pendingInvitations: rows.filter((row) => ['PENDING', 'PRICED', 'ACCEPTED'].includes(row.status)).length,
      influencerCost: agreed.reduce((total, amount) => total + amount.amount, 0),
      budget: campaign.budget,
    };
  }

  /** What a brand owes for a campaign, plus where to transfer it, in one read. */
  async summary(campaignId: string, brand: BrandContext) {
    const campaign = await this.campaign(campaignId, brand);
    const billing = await this.settings.get('billing');
    const [latest] = await this.db
      .select()
      .from(schema.campaignPayments)
      .where(eq(schema.campaignPayments.campaignId, campaignId))
      .orderBy(desc(schema.campaignPayments.submittedAt))
      .limit(1);
    // A receipt already submitted was quoted at the rate stored on it. Reading today's rate here
    // would move the breakdown under a number the brand has already paid against.
    const rate = latest ? latest.feeRateBp : await this.feeRateBp();
    const amounts = computePayment(campaign.budget ?? 0, rate);
    const bankConfigured = Boolean(billing.bank.bankName && billing.bank.accountName && billing.bank.iban);
    return {
      campaignId,
      state: campaign.status as CampaignStatusValue,
      currency: campaign.currency,
      budget: campaign.budget ?? 0,
      feeRateBp: amounts.feeRateBp,
      feeAmount: amounts.feeAmount,
      totalDue: amounts.totalDue,
      // A brand must never be shown an amount to transfer that a fee will later change.
      payable: amounts.totalDue !== null && bankConfigured,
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
    const rate = await this.feeRateBp();
    if (rate === null) throw new BadRequestException('The payment amount is not configured yet');
    const billing = await this.settings.get('billing');
    if (!billing.bank.iban) throw new BadRequestException('The transfer account is not configured yet');
    // The cost is the agreed prices of the invitations, not the brief's budget: the brand pays for what
    // its influencers agreed to. The three figures are stored with the row, so the brand and the admin
    // read the same breakdown and a later change to the fee rate cannot rewrite what was charged.
    const cost = await this.influencerCost(campaignId);
    if (cost.influencerCost === 0) {
      throw new ConflictException('No influencer has agreed a price on this campaign, so there is nothing to pay');
    }
    const amounts = computeCost({ influencerCost: cost.influencerCost, feeRateBp: rate, vatAmount: null });
    if (amounts.totalDue === null) throw new BadRequestException('The payment amount is not configured yet');

    const payment = await this.db.transaction(async (tx) => {
      // A brand may transfer while its campaign waits for approval and after the platform has taken
      // it: both mean money is outstanding. The old check demanded a transition into
      // AWAITING_PAYMENT, which refused the very state the payment page lists.
      if (!['AWAITING_APPROVAL', 'AWAITING_PAYMENT'].includes(campaign.status)) {
        throw new ConflictException('This campaign is not waiting for a payment');
      }
      const [payment] = await tx
        .insert(schema.campaignPayments)
        .values({
          campaignId,
          amount: amounts.totalDue as number,
          budget: campaign.budget ?? 0,
          currency: campaign.currency,
          feeRateBp: rate,
          influencerCost: amounts.influencerCost,
          serviceFee: amounts.serviceFee,
          vatAmount: amounts.vatAmount,
          receiptKey: body.receiptKey,
          reference: body.reference ?? null,
          submittedByUserId: userId,
        })
        .returning();
      await tx
        .update(schema.campaigns)
        .set({ status: 'AWAITING_PAYMENT', updatedAt: new Date() })
        .where(eq(schema.campaigns.id, campaignId));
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
    await this.notifications.emit(this.db, await paymentSubmittedRows(this.db, campaignId, payment.id));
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
    return this.db.transaction(async (tx) => {
      const [campaign] = await tx.select().from(schema.campaigns).where(eq(schema.campaigns.id, campaignId));
      if (!campaign) throw new NotFoundException('Campaign not found');
      const next: CampaignStatusValue = decision === 'APPROVED' ? 'AWAITING_PAYMENT' : 'DRAFT';
      assertCampaignTransition(campaign.status as CampaignStatusValue, next);
      // The note the reviewer typed is the brand's only account of why its campaign came back, so it
      // is written with the decision rather than accepted and dropped. An approval clears whatever a
      // previous rejection said: the campaign has moved on and a stale reason beside it would lie.
      const [updated] = await tx
        .update(schema.campaigns)
        .set({ status: next, decisionReason: decision === 'REJECTED' ? (note ?? null) : null, updatedAt: new Date() })
        .where(eq(schema.campaigns.id, campaignId))
        .returning();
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
  }

  /** A link to the receipt itself, so an admin can look before deciding. */
  async receipt(id: string) {
    const [row] = await this.db
      .select({ receiptKey: schema.campaignPayments.receiptKey })
      .from(schema.campaignPayments)
      .where(eq(schema.campaignPayments.id, id));
    if (!row) throw new NotFoundException('Payment not found');
    const link = this.storage.download(row.receiptKey);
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
        reference: schema.campaignPayments.reference,
        status: schema.campaignPayments.status,
        campaignStatus: schema.campaigns.status,
        submittedAt: schema.campaignPayments.submittedAt,
        reviewedAt: schema.campaignPayments.reviewedAt,
        reviewNote: schema.campaignPayments.reviewNote,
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
        submittedAt: schema.campaignPayments.submittedAt,
        reviewedAt: schema.campaignPayments.reviewedAt,
        reviewNote: schema.campaignPayments.reviewNote,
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

  /** Approval is the only path from a paid campaign to an active one, and it is one transaction. */
  async review(paymentId: string, adminUserId: string, decision: 'APPROVED' | 'REJECTED', note?: string) {
    const decided = await this.db.transaction(async (tx) => {
      const [payment] = await tx
        .select()
        .from(schema.campaignPayments)
        .where(eq(schema.campaignPayments.id, paymentId));
      if (!payment) throw new NotFoundException('Payment not found');
      if (payment.status !== 'SUBMITTED') throw new ConflictException('This payment was already reviewed');
      const [campaign] = await tx.select().from(schema.campaigns).where(eq(schema.campaigns.id, payment.campaignId));
      if (!campaign) throw new NotFoundException('Campaign not found');
      const next: CampaignStatusValue = decision === 'APPROVED' ? 'ACTIVE' : 'DRAFT';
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
      // Approval is the path that makes a paid campaign live, so it is also where the wizard's queued
      // selection becomes real invitations: the two happen in one transaction or neither happens.
      // Going live derives visit windows for any branch that has none, and refuses when a branch
      // prints visit hours it cannot turn into a window. Both happen inside this transaction, so a
      // campaign cannot end up live with a calendar nobody can book.
      const derivedVisitWindows =
        next === 'ACTIVE' ? (await releaseQueuedInvitees(tx as unknown as Db, payment.campaignId)).derivedVisitWindows : [];
      return { ...updated, derivedVisitWindows };
    });
    await this.notifications.emit(this.db, await paymentReviewedRows(this.db, paymentId, decision, note ?? null));
    return decided;
  }
}
