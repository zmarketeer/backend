import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { BrandContext } from '../../common/auth.types.js';
import { DB, schema, type Db } from '../../db/db.js';
import { ChatService } from '../chat/chat.service.js';
import { paymentReviewedRows, paymentSubmittedRows } from '../notifications/emitters.js';
import { NotificationsService, type NotificationRow } from '../notifications/notifications.service.js';
import { recordAudit } from '../platform/audit.service.js';
import { BrandClosureService } from '../wallet/brand-closure.service.js';
import { BrandLedgerService } from '../wallet/brand-ledger.service.js';
import { CampaignPricingService } from './campaign-pricing.service.js';
import { agreedAmount, SettlementsService } from './settlements.service.js';
import { offersCash } from './compensation.js';

type DbTx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** The wallet the money came from, as the payment row stores it. */
type WalletProviderValue = NonNullable<typeof schema.campaignPayments.$inferInsert['walletProvider']>;

/**
 * How a top-up was funded.
 *
 * The method's own facts travel with it. They used to be dropped at the route - the schema refused an
 * InstaPay top-up without an address and then the service had nowhere to put the address - so the row
 * that reached the review queue could not be matched to a statement. A receipt belongs to every method
 * that transferred money; a balance top-up transferred nothing and has neither.
 */
export type TopupFunding =
  | {
      source: 'TRANSFER' | 'INSTAPAY' | 'DIGITAL_WALLET';
      receiptKey: string;
      reference?: string;
      /** The address an InstaPay transfer came from: what an admin finds it by on a statement. */
      instapayAddress?: string;
      /** The wallet a transfer went to, and the number it came from. Both, or the row cannot be matched. */
      walletProvider?: WalletProviderValue;
      walletPhone?: string;
    }
  | { source: 'BALANCE' };

@Injectable()
export class CampaignTopupsService {
  private readonly logger = new Logger(CampaignTopupsService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly pricing: CampaignPricingService,
    private readonly notifications: NotificationsService,
    private readonly brandLedger: BrandLedgerService,
    private readonly closure: BrandClosureService,
    private readonly settlementsService: SettlementsService,
    private readonly chat: ChatService,
  ) {}

  private async emitNotificationBestEffort(label: string, id: string, buildRows: () => Promise<NotificationRow[]>) {
    try {
      await this.notifications.emit(this.db, await buildRows());
    } catch (err) {
      this.logger.error(`${label} ${id} :: ${(err as Error).message}`);
    }
  }

  private async requireBrandCampaign(campaignId: string, brand: BrandContext) {
    const [row] = await this.db
      .select()
      .from(schema.campaigns)
      .where(and(eq(schema.campaigns.id, campaignId), eq(schema.campaigns.brandId, brand.brandId)));
    if (!row) throw new NotFoundException('Campaign not found');
    return row;
  }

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

  private async priceTopup(
    campaign: { id: string; budget: number | null; currency: string; compensation: string },
    rows: Array<{ offerNet: number | null; proposedNet: number | null; priceApprovedAt: Date | null }>,
  ) {
    const amounts = rows.map((row) => agreedAmount(row));
    if (offersCash(campaign.compensation) && amounts.some((amount) => amount === null)) {
      throw new ConflictException({
        code: 'LATE_ROW_HAS_NO_PRICE',
        message: 'A participant added late has no agreed amount, so there is nothing to charge for',
      });
    }
    const influencerCost = amounts.reduce((total, amount) => total + (amount?.amount ?? 0), 0);
    const priced = await this.pricing.priceCampaign(campaign, { influencerCost, completedInvitations: rows.length });
    if (!offersCash(campaign.compensation) && priced.giftFeeAmount === null) {
      throw new BadRequestException({
        code: 'GIFT_FEE_NOT_SET',
        message: 'This country has no gift fee set, so a gift campaign cannot be priced here',
      });
    }
    if (priced.totalDue === null) throw new BadRequestException('The payment amount is not configured yet');
    return { ...priced, influencerCost };
  }

  /**
   * The standing top-up: the newest TOPUP payment on this campaign, whatever state it is in.
   *
   * Every status is answered rather than only SUBMITTED, because a rejection is the state a brand most needs to
   * read: the row carries the review note that says what to fix, and a screen that could only see filed top-ups
   * would go silent exactly when somebody asked for a change.
   */
  private async standingTopup(exec: Db, campaignId: string) {
    const [row] = await exec
      .select({
        id: schema.campaignPayments.id,
        amount: schema.campaignPayments.amount,
        currency: schema.campaignPayments.currency,
        status: schema.campaignPayments.status,
        submittedAt: schema.campaignPayments.submittedAt,
        reviewedAt: schema.campaignPayments.reviewedAt,
        reviewNote: schema.campaignPayments.reviewNote,
      })
      .from(schema.campaignPayments)
      .where(and(eq(schema.campaignPayments.campaignId, campaignId), eq(schema.campaignPayments.kind, 'TOPUP')))
      .orderBy(desc(schema.campaignPayments.submittedAt))
      .limit(1);
    return row ?? null;
  }

  /**
   * What the brand's screen needs to draw the top-up panel: the quote for what is still unpaid, and the standing
   * top-up beside it.
   *
   * Both in one answer on purpose. `unpaidLateRows` filters on `topupPaymentId IS NULL`, so the moment a brand
   * files a top-up the quote goes back to zero rows - which reads on a money screen exactly like "nobody was
   * added late", the opposite of the truth. Answering the two together means the empty quote and the filed
   * payment arrive in the same response and cannot disagree with each other in the gap between two reads.
   */
  async topupQuote(campaignId: string, brand: BrandContext) {
    const campaign = await this.requireBrandCampaign(campaignId, brand);
    const rows = await this.unpaidLateRows(this.db, campaignId);
    const standingTopup = await this.standingTopup(this.db, campaignId);
    if (rows.length === 0) return { campaignId, rows: [], totalDue: null, currency: campaign.currency, standingTopup };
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
      standingTopup,
    };
  }

  async submitTopup(campaignId: string, brand: BrandContext, userId: string, funding: TopupFunding) {
    // A top-up is a new commitment, so a brand on its way out cannot add one: the closure request froze spend,
    // and this is the third of the three places that would otherwise let it keep going.
    await this.closure.assertCanSpend(brand.brandId, 'TOPUP');
    const campaign = await this.requireBrandCampaign(campaignId, brand);
    if (!['ACTIVE', 'AWAITING_PAYMENT'].includes(campaign.status)) {
      throw new ConflictException({ code: 'CAMPAIGN_NOT_PAYABLE', message: 'This campaign cannot take a top-up in its current state' });
    }
    // The same demand the route's schema makes, made again where the row is written. A method whose fact
    // is missing would file a transfer nobody can match to a statement, and the route is not the only
    // caller this service will ever have.
    if (funding.source === 'INSTAPAY' && !funding.instapayAddress) {
      throw new BadRequestException({ code: 'INSTAPAY_ADDRESS_REQUIRED', message: 'An InstaPay top-up needs the address it was sent from' });
    }
    if (funding.source === 'DIGITAL_WALLET' && (!funding.walletProvider || !funding.walletPhone)) {
      throw new BadRequestException({ code: 'WALLET_FACTS_REQUIRED', message: 'A wallet top-up needs the provider and the number it came from' });
    }
    const rows = await this.unpaidLateRows(this.db, campaignId);
    if (rows.length === 0) {
      throw new ConflictException({ code: 'NO_LATE_ADDITIONS_TO_PAY', message: 'No participant added late has agreed and is waiting to be paid for' });
    }
    const priced = await this.priceTopup(campaign, rows);
    const payment = await this.db.transaction(async (tx) => {
      await tx.select({ id: schema.campaigns.id }).from(schema.campaigns).where(eq(schema.campaigns.id, campaignId)).for('update');
      await this.assertNoStandingTopup(tx, campaignId);
      if (funding.source === 'BALANCE') {
        await this.assertBrandBalanceCovers(tx, brand.brandId, campaign.currency, priced.totalDue!);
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
          giftFeeAmount: 'giftFeeAmount' in priced ? priced.giftFeeAmount : null,
          giftParticipants: 'giftParticipants' in priced ? priced.giftParticipants : 0,
          // Every method that transferred money has a receipt and a reference: the method does not decide
          // whether the brand uploaded one, and storing them only for transfers threw away the receipt on
          // an InstaPay or wallet top-up. A balance top-up transferred nothing and carries neither.
          receiptKey: funding.source === 'BALANCE' ? null : funding.receiptKey,
          reference: funding.source === 'BALANCE' ? null : (funding.reference ?? null),
          fundingSource: funding.source,
          // The fact that makes the transfer findable: stored for the method that needs it, null for the
          // ones that do not, so exactly one set is filled and the row says which method it was.
          instapayAddress: funding.source === 'INSTAPAY' ? (funding.instapayAddress ?? null) : null,
          walletProvider: funding.source === 'DIGITAL_WALLET' ? (funding.walletProvider ?? null) : null,
          walletPhone: funding.source === 'DIGITAL_WALLET' ? (funding.walletPhone ?? null) : null,
          submittedByUserId: userId,
        })
        .returning();
      const attached = await tx
        .update(schema.invitations)
        .set({ topupPaymentId: row.id, updatedAt: new Date() })
        .where(and(inArray(schema.invitations.id, rows.map((r) => r.id)), eq(schema.invitations.status, 'ACCEPTED'), isNull(schema.invitations.topupPaymentId)))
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
    await this.emitNotificationBestEffort('TOPUP_NOTIFICATION_FAILED', payment.id, () =>
      paymentSubmittedRows(this.db, campaignId, payment.id),
    );
    return payment;
  }

  async reviewTopup(paymentId: string, adminUserId: string, decision: 'APPROVED' | 'REJECTED', note?: string) {
    const decided = await this.db.transaction(async (tx) => {
      const [payment] = await tx.select().from(schema.campaignPayments).where(eq(schema.campaignPayments.id, paymentId)).for('update');
      if (!payment) throw new NotFoundException('Payment not found');
      if (payment.status !== 'SUBMITTED') throw new ConflictException('This payment was already reviewed');
      const [campaign] = await tx.select().from(schema.campaigns).where(eq(schema.campaigns.id, payment.campaignId));
      if (!campaign) throw new NotFoundException('Campaign not found');
      const covered = await tx.select().from(schema.invitations).where(eq(schema.invitations.topupPaymentId, paymentId)).for('update');

      if (decision === 'REJECTED') {
        return this.rejectTopupTx(tx, { payment, covered, adminUserId, note });
      }
      return this.approveTopupTx(tx, { payment, campaign, covered, adminUserId, note });
    });
    await this.emitNotificationBestEffort('TOPUP_NOTIFICATION_FAILED', paymentId, () =>
      paymentReviewedRows(this.db, paymentId, decision, note ?? null),
    );
    return decided;
  }

  private async assertNoStandingTopup(tx: DbTx, campaignId: string) {
    const [standing] = await tx
      .select({ id: schema.campaignPayments.id })
      .from(schema.campaignPayments)
      .where(and(eq(schema.campaignPayments.campaignId, campaignId), eq(schema.campaignPayments.kind, 'TOPUP'), eq(schema.campaignPayments.status, 'SUBMITTED')))
      .limit(1);
    if (standing) {
      throw new ConflictException({ code: 'TOPUP_ALREADY_SUBMITTED', message: 'A top-up for this campaign is already waiting for review' });
    }
  }

  private async assertBrandBalanceCovers(tx: DbTx, brandId: string, currency: string, totalDue: number) {
    const figures = await this.brandLedger.figures(tx as unknown as Db, brandId);
    const available = figures.find((figure) => figure.currency === currency)?.available ?? 0;
    if (totalDue > available) {
      throw new ConflictException({
        code: 'BRAND_BALANCE_SHORT',
        message: `The brand's ${currency} balance is ${available} and this top-up costs ${totalDue}`,
        available,
        totalDue,
        currency,
      });
    }
  }

  private async rejectTopupTx(
    tx: DbTx,
    input: {
      payment: typeof schema.campaignPayments.$inferSelect;
      covered: (typeof schema.invitations.$inferSelect)[];
      adminUserId: string;
      note?: string;
    },
  ) {
    const { payment, covered, adminUserId, note } = input;
    const [updated] = await tx
      .update(schema.campaignPayments)
      .set({ status: 'REJECTED', reviewedByUserId: adminUserId, reviewedAt: new Date(), reviewNote: note ?? null })
      .where(eq(schema.campaignPayments.id, payment.id))
      .returning();
    await tx
      .update(schema.invitations)
      .set({ topupPaymentId: null, updatedAt: new Date() })
      .where(and(eq(schema.invitations.topupPaymentId, payment.id), eq(schema.invitations.status, 'ACCEPTED')));
    await recordAudit(tx as unknown as Db, {
      scope: 'PLATFORM',
      actorUserId: adminUserId,
      action: 'PAYMENT_REJECTED',
      subjectKind: 'CAMPAIGN_PAYMENT',
      subjectId: payment.id,
      from: { paymentStatus: payment.status },
      to: { paymentStatus: 'REJECTED' },
      metadata: {
        campaignId: payment.campaignId,
        kind: 'TOPUP',
        amount: payment.amount,
        currency: payment.currency,
        note: note ?? null,
        invitationIds: covered.map((r) => r.id),
      },
    });
    return updated;
  }

  private async approveTopupTx(
    tx: DbTx,
    input: {
      payment: typeof schema.campaignPayments.$inferSelect;
      campaign: typeof schema.campaigns.$inferSelect;
      covered: (typeof schema.invitations.$inferSelect)[];
      adminUserId: string;
      note?: string;
    },
  ) {
    const { payment, campaign, covered, adminUserId, note } = input;
    this.assertTopupApprovable(payment, campaign, covered);
    const [updated] = await tx
      .update(schema.campaignPayments)
      .set({ status: 'APPROVED', reviewedByUserId: adminUserId, reviewedAt: new Date(), reviewNote: note ?? null })
      .where(eq(schema.campaignPayments.id, payment.id))
      .returning();
    await this.moveTopupLedgerFunds(tx, payment, campaign, adminUserId);
    // The late participants this top-up paid for are the ones its fee was charged over, so they are the ones
    // the record names. A participant already charged - by a receipt that was later rejected and re-priced -
    // writes nothing, because the row that exists is the proof the fee was taken once.
    if (!offersCash(campaign.compensation)) {
      await this.pricing.recordGiftFeeAccruals(tx as unknown as Db, {
        campaignId: campaign.id,
        paymentId: payment.id,
        invitationIds: covered.map((row) => row.id),
        amount: payment.giftFeeAmount,
        currency: payment.currency,
      });
    }
    await this.completeCoveredInvitations(tx, payment, campaign, covered, adminUserId);
    await recordAudit(tx as unknown as Db, {
      scope: 'PLATFORM',
      actorUserId: adminUserId,
      action: 'PAYMENT_APPROVED',
      subjectKind: 'CAMPAIGN_PAYMENT',
      subjectId: payment.id,
      from: { paymentStatus: payment.status, campaignStatus: campaign.status },
      to: { paymentStatus: 'APPROVED', campaignStatus: campaign.status },
      metadata: {
        campaignId: payment.campaignId,
        kind: 'TOPUP',
        amount: payment.amount,
        currency: payment.currency,
        fundingSource: payment.fundingSource,
        invitationIds: covered.map((r) => r.id),
      },
    });
    return updated;
  }

  private assertTopupApprovable(
    payment: typeof schema.campaignPayments.$inferSelect,
    campaign: typeof schema.campaigns.$inferSelect,
    covered: (typeof schema.invitations.$inferSelect)[],
  ) {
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
    const cost = covered.reduce((total, row) => total + (agreedAmount(row)?.amount ?? 0), 0);
    if (offersCash(campaign.compensation) && cost !== payment.influencerCost) {
      // Two different causes reach this line, and they send an operator to two different places. A stored zero
      // is a missing figure - the payment never recorded what it covers - and telling the operator the agreed
      // amounts changed sends them to check agreements that are correct, after which they distrust the screen.
      if (payment.influencerCost === 0 && cost > 0) {
        throw new ConflictException({
          code: 'TOPUP_OUT_OF_DATE',
          message: `This top-up was filed with no influencer cost recorded, but the participants it covers are owed ${cost} ${campaign.currency}. Reject it so the brand can file again, and report the missing figure - it is not a change in what was agreed`,
          storedInfluencerCost: payment.influencerCost,
          actualInfluencerCost: cost,
        });
      }
      throw new ConflictException({
        code: 'TOPUP_OUT_OF_DATE',
        message: `The agreed amounts changed after this top-up was filed: it was priced at ${payment.influencerCost} ${campaign.currency} and the participants it covers are now owed ${cost} ${campaign.currency}. Reject it so the brand can file again`,
        storedInfluencerCost: payment.influencerCost,
        actualInfluencerCost: cost,
      });
    }
  }

  private async moveTopupLedgerFunds(
    tx: DbTx,
    payment: typeof schema.campaignPayments.$inferSelect,
    campaign: typeof schema.campaigns.$inferSelect,
    adminUserId: string,
  ) {
    const [locked] = await tx.select({ id: schema.brands.id }).from(schema.brands).where(eq(schema.brands.id, campaign.brandId)).for('update');
    if (!locked) throw new NotFoundException('Brand not found');
    if (payment.fundingSource === 'TRANSFER') {
      await this.brandLedger.creditTransfer(tx as unknown as Db, {
        brandId: campaign.brandId,
        currency: payment.currency,
        amount: payment.amount,
        campaignId: payment.campaignId,
        paymentId: payment.id,
        reason: 'تحويل بنكي معتمد لإضافة مؤثرين إلى الحملة',
        externalRef: payment.reference,
        actorUserId: adminUserId,
      });
    } else {
      await this.assertBrandBalanceCovers(tx, campaign.brandId, payment.currency, payment.amount);
    }
    await this.brandLedger.debitSpend(tx as unknown as Db, {
      brandId: campaign.brandId,
      currency: payment.currency,
      amount: payment.amount,
      campaignId: payment.campaignId,
      paymentId: payment.id,
      reason: 'دفع إضافة مؤثرين من رصيد البراند',
    });
  }

  private async completeCoveredInvitations(
    tx: DbTx,
    payment: typeof schema.campaignPayments.$inferSelect,
    campaign: typeof schema.campaigns.$inferSelect,
    covered: (typeof schema.invitations.$inferSelect)[],
    adminUserId: string,
  ) {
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
        metadata: { campaignId: payment.campaignId, topupPaymentId: payment.id },
      });
    }
  }
}
