import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { BrandContext } from '../../common/auth.types.js';
import { DB, schema, type Db } from '../../db/db.js';
import { releaseQueuedInvitees } from './campaigns.service.js';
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
    // The same value the arithmetic uses, stored with the row: the fee included is `amount - budget` by
    // construction, so the release row never reconstructs it from the rate.
    const budget = campaign.budget ?? 0;
    const amounts = computePayment(budget, rate);
    if (amounts.totalDue === null) throw new BadRequestException('The payment amount is not configured yet');

    const payment = await this.db.transaction(async (tx) => {
      // The brand transfers before the review, so a receipt is accepted while the campaign is a draft
      // or already waiting for approval - a resubmission after a rejection is the second case. The
      // campaign stays where it is: submitting the receipt is what puts it in front of the admin, and
      // the review is the admin's act, not a side effect of a file arriving.
      if (!['DRAFT', 'AWAITING_APPROVAL', 'AWAITING_PAYMENT'].includes(campaign.status)) {
        throw new ConflictException('This campaign is not waiting for a payment');
      }
      const nextStatus = campaign.status === 'AWAITING_PAYMENT' ? 'AWAITING_PAYMENT' : 'AWAITING_APPROVAL';
      const [payment] = await tx
        .insert(schema.campaignPayments)
        .values({
          campaignId,
          amount: amounts.totalDue as number,
          budget,
          currency: campaign.currency,
          feeRateBp: rate,
          receiptKey: body.receiptKey,
          reference: body.reference ?? null,
          submittedByUserId: userId,
        })
        .returning();
      await tx
        .update(schema.campaigns)
        .set({ status: nextStatus, updatedAt: new Date() })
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
        to: { campaignStatus: nextStatus, paymentStatus: payment.status },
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
      // Approval lands in READY, not in a payment wait: the money is already in, because the receipt
      // travels with the submission. READY is the brand's cue to press start.
      const next: CampaignStatusValue = decision === 'APPROVED' ? 'READY' : 'DRAFT';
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
      .where(eq(schema.campaignPayments.campaignId, campaignId))
      .orderBy(desc(schema.campaignPayments.submittedAt))
      .limit(1);
    return {
      campaignId,
      campaignStatus: campaign.status,
      payment: latest ? await this.detail(latest.id) : null,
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
      // Approving the money approves the campaign with it: the receipt travelled with the submission, so
      // there is nothing left to wait for except the brand's own start. A campaign still in
      // AWAITING_PAYMENT was submitted under the old order, where approval came first, and it goes live
      // here as it always did.
      const legacy = campaign.status === 'AWAITING_PAYMENT';
      const next: CampaignStatusValue = decision === 'APPROVED' ? (legacy ? 'ACTIVE' : 'READY') : 'DRAFT';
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
