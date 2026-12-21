import { ConflictException, Inject, Injectable } from '@nestjs/common';
import { SettingsService } from '../platform/settings.service.js';
import { chargeGiftFeeForInvitation } from './gift-fee.service.js';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';
import { rowFee, rowVat } from '../wallet/brand-ledger.service.js';
import { recordAudit } from '../platform/audit.service.js';
import { figuresAreReproducible } from './rates.js';
import { invoiceNumber, taxOf } from '../wallet/statement.js';
import { dateKeyInOperatingZone } from '../../common/local-day.js';

/** A database handle, so every write here can join the transaction that moved the agreement. */
type Handle = Db;

export type AgreedAmount = { amount: number; basis: 'OFFER_ACCEPTED' | 'COUNTER_APPROVED' };

/**
 * What an agreement is worth, and which of the two numbers it is.
 *
 * `proposedNet` with an approval behind it is the counter the brand accepted; every other agreed
 * invitation took the campaign's own offer. A request nobody approved is not an amount owed, so a
 * PRICED invitation with no approval answers null here even though it carries a number.
 */
export function agreedAmount(invitation: {
  offerNet: number | null;
  proposedNet: number | null;
  priceApprovedAt: Date | null;
}): AgreedAmount | null {
  if (invitation.priceApprovedAt && invitation.proposedNet !== null) {
    return { amount: invitation.proposedNet, basis: 'COUNTER_APPROVED' };
  }
  if (invitation.offerNet !== null) return { amount: invitation.offerNet, basis: 'OFFER_ACCEPTED' };
  return null;
}

/**
 * Whether the work behind an agreement actually happened.
 *
 * `COMPLETED` on an invitation is the agreement axis and says nothing about delivery: an invitation
 * reaches it by accepting an offer, with no visit and no post. Delivery lives on the execution axis, and
 * `CONTENT_APPROVED` is the only value that means the work was done and seen.
 *
 * Check-in used to count as delivery and does not any more. Arriving is not delivering: a check-in says she
 * was at the branch, and the money follows the coverage somebody approved. A visit whose coverage is
 * rejected therefore does not pay, which is the whole point of the change.
 */
export const DELIVERED_EXECUTION = ['CONTENT_APPROVED'] as const;

export function isDelivered(executionStatus: string): boolean {
  return (DELIVERED_EXECUTION as readonly string[]).includes(executionStatus);
}

/**
 * The settlement ledger: what the platform owes, to whom, and in which currency.
 *
 * One live row per invitation. It accrues when the agreement completes, becomes payable only when the
 * execution axis shows the work happened, and is paid once. A correction is another row pointing at the
 * one it corrects; a paid row is never edited and never deleted.
 */
@Injectable()
export class SettlementsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly settings: SettingsService,
  ) {}

  /**
   * Accrues the row for an invitation that has just completed its agreement, inside the caller's
   * transaction so the agreement and the money it creates land together or not at all.
   *
   * Refuses when the campaign's remaining budget cannot cover it: the budget is a ceiling, and an
   * agreement that would cross it is rejected here rather than discovered at settlement time.
   */
  async accrue(tx: Handle, invitationId: string) {
    const [invitation] = await tx
      .select({
        id: schema.invitations.id,
        campaignId: schema.invitations.campaignId,
        influencerId: schema.invitations.influencerId,
        offerNet: schema.invitations.offerNet,
        proposedNet: schema.invitations.proposedNet,
        priceApprovedAt: schema.invitations.priceApprovedAt,
        executionStatus: schema.invitations.executionStatus,
      })
      .from(schema.invitations)
      .where(eq(schema.invitations.id, invitationId));
    if (!invitation) throw new ConflictException('Invitation not found');

    const agreed = agreedAmount(invitation);
    // A gift-only campaign owes her no money, so no settlement is written - but the platform's fee is charged
    // per participant, and this is the moment the participant settles. The fee row is written here, in the
    // same transaction as the agreement that produced it, so the two cannot disagree.
    if (!agreed) {
      await chargeGiftFeeForInvitation(tx, invitationId, this.settings, 'ACCEPTED');
      return null;
    }

    // A suspended account accrues nothing while it is suspended: Ahmed's rule is that a suspended
    // influencer does not block the campaign, owes no proofs, and has no dues unless an admin
    // reactivates the account. So an agreement completed while she is suspended writes no row at all,
    // and the campaign's budget keeps that money. Rows already accrued while she was active are left
    // exactly as they are: the suspension stops new dues, it does not erase money already owed.
    //
    // OPEN, and deliberately not decided here: whether reactivating her should back-accrue the
    // agreements completed during the suspension. Ahmed has not answered it, and there is no
    // suspension history to date a period from, so a back-accrual would have to guess which part of a
    // period was suspended. Until he answers, reactivation accrues nothing and this branch stands.
    const [account] = await tx
      .select({ isActive: schema.users.isActive })
      .from(schema.influencers)
      .innerJoin(schema.users, eq(schema.users.id, schema.influencers.userId))
      .where(eq(schema.influencers.id, invitation.influencerId));
    // No row means the influencer has no login account at all, which is not a suspension.
    if (account && account.isActive === false) return null;

    const [campaign] = await tx
      .select({
        id: schema.campaigns.id,
        brandId: schema.campaigns.brandId,
        currency: schema.campaigns.currency,
        budget: schema.campaigns.budget,
        paymentModel: schema.campaigns.paymentModel,
      })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, invitation.campaignId));
    if (!campaign) throw new ConflictException('Campaign not found');

    // A fixed amount per influencer is not a ceiling and not a campaign total: it is the influencer's own
    // posted rate for that kind of work, and the two sides may agree a higher or a lower number on this
    // campaign. So nothing is compared against it here. The guard on the money is the brand approving the
    // counter and the brand seeing the total before paying - not a check at accrual, which runs after both
    // of them have already agreed.

    const [live] = await tx
      .select({ total: sql<number>`coalesce(sum(${schema.settlements.amount}), 0)::int` })
      .from(schema.settlements)
      // A reversal row is money owed again for an agreement already counted, not a new agreement, so it
      // is not part of what the budget has committed.
      .where(and(eq(schema.settlements.campaignId, campaign.id), isNull(schema.settlements.reversalOfId), inArray(schema.settlements.status, ['ACCRUED', 'PAYABLE', 'PAID'])));
    const committed = live?.total ?? 0;
    const budget = campaign.budget ?? 0;
    const remaining = budget - committed;
    if (campaign.paymentModel !== 'PER_INFLUENCER' && agreed.amount > remaining) {
      throw new ConflictException({
        code: 'SETTLEMENT_EXCEEDS_BUDGET',
        message: `The campaign's remaining budget is ${remaining} ${campaign.currency} and this agreement is ${agreed.amount} ${campaign.currency}`,
        remaining,
        amount: agreed.amount,
        currency: campaign.currency,
      });
    }

    const [row] = await tx
      .insert(schema.settlements)
      .values({
        campaignId: campaign.id,
        invitationId: invitation.id,
        influencerId: invitation.influencerId,
        brandId: campaign.brandId,
        currency: campaign.currency,
        amount: agreed.amount,
        basis: agreed.basis,
        status: isDelivered(invitation.executionStatus) ? 'PAYABLE' : 'ACCRUED',
        ...(isDelivered(invitation.executionStatus) ? { payableAt: new Date() } : {}),
      })
      .onConflictDoNothing()
      .returning();
    return row ?? null;
  }

  /**
   * Moves an accrued row to payable once the execution axis shows the work happened. Idempotent, and it
   * never touches a row that is already paid, void or reversed.
   */
  async markPayable(tx: Handle, invitationId: string) {
    const [row] = await tx
      .update(schema.settlements)
      .set({ status: 'PAYABLE', payableAt: new Date(), updatedAt: new Date() })
      .where(and(eq(schema.settlements.invitationId, invitationId), eq(schema.settlements.status, 'ACCRUED')))
      .returning();
    return row ?? null;
  }

  /**
   * Takes back a row that was payable because the coverage behind it was rejected or sent back.
   *
   * Two cases, and they are deliberately different:
   *
   * - Nothing has been paid: the row goes back to accrued and carries the reason in words, so the ledger
   *   says why the money is not there any more rather than the number quietly changing.
   * - Money has already moved: the row is left exactly as it is. A paid row is never edited, so this
   *   becomes a named exception for a human - the reason is written on the row and an audit entry says the
   *   coverage was rejected after payment - instead of a silent reversal nobody decided.
   */
  async markUnpayable(tx: Handle, invitationId: string, reason: string) {
    const unpaid = await tx
      .update(schema.settlements)
      .set({ status: 'ACCRUED', payableAt: null, unpayableReason: reason, updatedAt: new Date() })
      .where(and(eq(schema.settlements.invitationId, invitationId), eq(schema.settlements.status, 'PAYABLE')))
      .returning();
    const paid = await tx
      .select({ id: schema.settlements.id })
      .from(schema.settlements)
      .where(and(eq(schema.settlements.invitationId, invitationId), eq(schema.settlements.status, 'PAID')));
    if (paid.length) {
      await tx
        .update(schema.settlements)
        .set({ unpayableReason: reason, updatedAt: new Date() })
        .where(and(eq(schema.settlements.invitationId, invitationId), eq(schema.settlements.status, 'PAID')));
    }
    return { reverted: unpaid.length, paidButRejected: paid.length };
  }

  /**
   * One campaign's ledger: every row, and the totals a screen puts above them.
   *
   * The totals are per currency, and the campaign has exactly one, so a settlement is never added to a
   * settlement in another currency. `committed` is what the agreements have taken out of the budget,
   * `settled` what has been paid, and `remaining` is the ceiling left for the next agreement.
   */
  async forCampaign(campaignId: string) {
    const [campaign] = await this.db
      .select({ id: schema.campaigns.id, currency: schema.campaigns.currency, budget: schema.campaigns.budget, brandId: schema.campaigns.brandId })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, campaignId));
    if (!campaign) return null;
    const rows = await this.db
      .select({
        id: schema.settlements.id,
        invitationId: schema.settlements.invitationId,
        influencerId: schema.settlements.influencerId,
        influencerName: schema.influencers.displayName,
        amount: schema.settlements.amount,
        paidAmount: schema.settlements.paidAmount,
        currency: schema.settlements.currency,
        basis: schema.settlements.basis,
        status: schema.settlements.status,
        agreedAt: schema.settlements.agreedAt,
        payableAt: schema.settlements.payableAt,
        paidAt: schema.settlements.paidAt,
        paymentReference: schema.settlements.paymentReference,
        voidedAt: schema.settlements.voidedAt,
        voidReason: schema.settlements.voidReason,
        unpayableReason: schema.settlements.unpayableReason,
        reversalOfId: schema.settlements.reversalOfId,
        executionStatus: schema.invitations.executionStatus,
      })
      .from(schema.settlements)
      .innerJoin(schema.influencers, eq(schema.influencers.id, schema.settlements.influencerId))
      .innerJoin(schema.invitations, eq(schema.invitations.id, schema.settlements.invitationId))
      .where(eq(schema.settlements.campaignId, campaignId))
      .orderBy(asc(schema.settlements.agreedAt));
    // An agreement is one original row. A reversal is another row pointing at a paid original, so it is
    // owed again without being a second agreement: it counts toward payable and never toward committed.
    // A cancelled check-in is work nobody will be paid for, so it is not an agreement worth its amount: it counts
    // toward nothing, exactly as if it had never been agreed. The row stays on the record, unedited.
    const cancelled = (row: { executionStatus: string }) => row.executionStatus === 'CANCELED';
    const originals = rows.filter((row) => row.status !== 'VOID' && row.reversalOfId === null && !cancelled(row));
    const reversed = new Set(rows.filter((row) => row.status !== 'VOID' && row.reversalOfId !== null).map((row) => row.reversalOfId as string));
    const sum = (list: typeof rows) => list.reduce((total, row) => total + row.amount, 0);
    // A campaign whose budget was never recorded has no budget, not a budget of zero. Subtracting from a zero
    // that means "not set" is what printed «الميزانية 0» and a remainder of minus two thousand five hundred on a
    // campaign nobody had budgeted: a remainder only exists once there is a budget to subtract from.
    const budget = campaign.budget ?? null;
    const committed = sum(originals);
    const [release] = await this.db
      .select()
      .from(schema.campaignReleases)
      .where(eq(schema.campaignReleases.campaignId, campaignId));
    return {
      campaignId,
      currency: campaign.currency,
      budget,
      totals: {
        committed,
        accrued: sum(originals.filter((row) => row.status === 'ACCRUED')),
        // What is still owed on a delivered row. A row can be paid in parts, so a payable row answers
        // its remainder rather than its whole amount, and `paid` answers what actually went out.
        payable: rows.filter((row) => row.status === 'PAYABLE').reduce((total, row) => total + (row.amount - row.paidAmount), 0),
        // A paid row that has been reversed no longer counts as paid: the money is owed again, and the
        // row that owes it is the reversal. The original stays on the record unedited.
        paid: rows.filter((row) => !reversed.has(row.id)).reduce((total, row) => total + row.paidAmount, 0),
        remaining: budget === null ? null : budget - committed,
      },
      rows,
      release: release
        ? {
            released: release.released,
            unusedBudget: release.unusedBudget,
            feeDifference: release.feeDifference,
            settled: release.settled,
            feePaid: release.feePaid,
            feeOnSettled: release.feeOnSettled,
            // The agreed work that was still ACCRUED at close: outside `settled`, held back from the
            // unused budget, and stated here so the arithmetic on the page reconciles.
            accruedAtClose: release.accruedAtClose,
            closedPath: release.closedPath,
            createdAt: release.createdAt,
          }
        : null,
    };
  }

  /**
   * Reverses a payment: the original stays exactly as it was, and a new row owes the same amount again.
   * Committed does not move; paid falls by the amount; the fee is not refunded here, it follows what
   * settles at close. A row is reversed once (the unique index), and only a PAID row can be.
   */
  async reverse(tx: Handle, settlementId: string) {
    const [original] = await tx.select().from(schema.settlements).where(eq(schema.settlements.id, settlementId));
    if (!original) return { kind: 'NOT_FOUND' as const };
    if (original.status !== 'PAID') return { kind: 'NOT_PAID' as const, status: original.status };
    const [existing] = await tx
      .select({ id: schema.settlements.id })
      .from(schema.settlements)
      .where(and(eq(schema.settlements.reversalOfId, settlementId), inArray(schema.settlements.status, ['ACCRUED', 'PAYABLE', 'PAID'])));
    if (existing) return { kind: 'ALREADY_REVERSED' as const, id: existing.id };
    const [row] = await tx
      .insert(schema.settlements)
      .values({
        campaignId: original.campaignId,
        invitationId: original.invitationId,
        influencerId: original.influencerId,
        brandId: original.brandId,
        currency: original.currency,
        amount: original.amount,
        basis: original.basis,
        status: 'PAYABLE',
        agreedAt: original.agreedAt,
        payableAt: new Date(),
        reversalOfId: original.id,
      })
      .returning();
    return { kind: 'REVERSED' as const, row, original };
  }

  /**
   * What goes back to the brand when its campaign closes, written in the closing transaction.
   *
   * The fee follows what settled: the rate stored on the payment is applied to the paid-in-or-payable
   * total, and the difference from the fee that was charged comes back with the budget that was never
   * committed. Every number is read from the payment row, so editing the campaign's budget afterwards
   * moves nothing. A campaign with no approved payment has nothing to release and writes nothing.
   */
  /**
   * Freeze her statement for a campaign that has just closed.
   *
   * The live statement is a view of this ledger, which is right while the campaign is open and wrong the moment
   * it closes: a brand files the document, and a later void, reversal or correction would rewrite a page that
   * has already been sent to somebody's accountant. So the close writes the figures as they stand, in the same
   * transaction that closes the campaign, and the read serves them from then on.
   *
   * Idempotent: a second close, or a close that was already released, finds the rows there and writes nothing.
   * Only lines that owe money or have paid it are frozen - an ACCRUED line is an agreement whose work is not
   * recorded, and a VOID line owes nothing.
   */
  async freezeStatements(tx: Handle, campaignId: string) {
    const rows = await tx
      .select({
        id: schema.settlements.id,
        influencerId: schema.settlements.influencerId,
        brandId: schema.settlements.brandId,
        amount: schema.settlements.amount,
        currency: schema.settlements.currency,
        status: schema.settlements.status,
        agreedAt: schema.settlements.agreedAt,
      })
      .from(schema.settlements)
      .where(and(eq(schema.settlements.campaignId, campaignId), inArray(schema.settlements.status, ['PAYABLE', 'PAID'])));
    if (rows.length === 0) return { frozen: 0 };

    // The rate the country setting holds, resolved the same way the live read resolves it: a campaign with no
    // branch, or branches in two countries, has no single rate and the statement says the rate is not set.
    const tax = await this.taxRateForCampaign(tx, campaignId);
    await tx
      .insert(schema.settlementStatements)
      .values(
        rows.map((row) => {
          const { taxAmount, gross } = taxOf(row.amount, tax.rateBp);
          return {
            settlementId: row.id,
            campaignId,
            influencerId: row.influencerId,
            brandId: row.brandId,
            invoiceNumber: invoiceNumber({ id: row.id, agreedAt: row.agreedAt }),
            issuedAt: row.agreedAt,
            amount: row.amount,
            currency: row.currency,
            taxCountryCode: tax.countryCode,
            taxRateBp: tax.rateBp,
            taxAmount,
            gross,
            statusAtClose: row.status,
          };
        }),
      )
      .onConflictDoNothing();
    return { frozen: rows.length };
  }

  /** The one country a campaign's branches name, and the rate that country sets. Nulls when it names none or two. */
  private async taxRateForCampaign(tx: Handle, campaignId: string): Promise<{ countryCode: string | null; rateBp: number | null }> {
    const branches = await tx
      .select({ countryCode: schema.branches.countryCode })
      .from(schema.campaignBranches)
      .innerJoin(schema.branches, eq(schema.branches.id, schema.campaignBranches.branchId))
      .where(eq(schema.campaignBranches.campaignId, campaignId));
    const countries = [...new Set(branches.map((row) => row.countryCode).filter((code): code is string => !!code))];
    if (countries.length !== 1) return { countryCode: null, rateBp: null };
    const [country] = await tx
      .select({ rateBp: schema.countries.taxRateBp })
      .from(schema.countries)
      .where(eq(schema.countries.code, countries[0]));
    return { countryCode: countries[0], rateBp: country?.rateBp ?? null };
  }

  /**
   * The influencer cost of the agreements one payment covered, read inside the caller's transaction.
   *
   * `scope` names the payment: the campaign's own payment covers every row that is not a late addition, and a
   * top-up covers exactly the late rows attached to it. Two payments therefore never read the same agreement.
   */
  private async agreedCost(tx: Handle, campaignId: string, scope: { topupPaymentId: string | null }): Promise<number> {
    const rows = await tx
      .select({
        offerNet: schema.invitations.offerNet,
        proposedNet: schema.invitations.proposedNet,
        priceApprovedAt: schema.invitations.priceApprovedAt,
        status: schema.invitations.status,
        lateAddition: schema.invitations.lateAddition,
        topupPaymentId: schema.invitations.topupPaymentId,
      })
      .from(schema.invitations)
      .where(eq(schema.invitations.campaignId, campaignId));
    return rows
      .filter((row) => (scope.topupPaymentId === null ? !row.lateAddition : row.topupPaymentId === scope.topupPaymentId))
      .filter((row) => row.status === 'COMPLETED')
      .map((row) => agreedAmount(row))
      .filter((agreed): agreed is AgreedAmount => agreed !== null)
      .reduce((total, agreed) => total + agreed.amount, 0);
  }

  /**
   * What a closing campaign gives back, netted payment by payment.
   *
   * A campaign has one payment that started it and, after #329, can have top-ups for participants added later.
   * Each settlement row is netted against the payment that actually covered it, at that payment's own stored
   * rates, and the totals are the sums: a rate that moved between two payments is never re-applied to the
   * earlier one, and a row is never netted against money that did not pay for it.
   *
   * If a row cannot be attributed to exactly one approved payment the close writes nothing and says why. An
   * ambiguous refund is worse than a late one, so no rule picks a payment for it.
   */
  async release(tx: Handle, campaignId: string, closedPath: 'BRAND_COMPLETED' | 'ADMIN_COMPLETED' | 'SYSTEM_COMPLETED' | 'BRAND_CANCELED' | 'ADMIN_CANCELED', returned = 0) {
    const approved = await tx
      .select()
      .from(schema.campaignPayments)
      .where(and(eq(schema.campaignPayments.campaignId, campaignId), eq(schema.campaignPayments.status, 'APPROVED')))
      .orderBy(asc(schema.campaignPayments.submittedAt));
    if (approved.length === 0) return { kind: 'NO_PAYMENT' as const };
    const campaignPayments = approved.filter((payment) => payment.kind === 'CAMPAIGN');
    // The campaign's own payment is the latest one, as it always was; a campaign cancelled before its own payment
    // was made has only top-ups, and the first of them names the release row.
    const payment = campaignPayments.length > 0 ? campaignPayments[campaignPayments.length - 1] : approved[0];
    // A payment from before the budget was stored cannot be netted without guessing it.
    const noBudget = approved.find((candidate) => candidate.budget === null);
    if (noBudget) return { kind: 'NO_BUDGET' as const, paymentId: noBudget.id };
    // A gift payment carries no percentage, because the percentage never priced it: the country's gift fee
    // did. There is no budget-and-fee split to make, so the release says so by name instead of dividing by
    // a rate that does not exist.
    if (approved.some((candidate) => candidate.feeRateBp === null)) return { kind: 'GIFT_PAYMENT' as const, paymentId: payment.id };
    // A stored influencer cost of zero on a payment that took money is a missing figure, not a stored one.
    //
    // A receipt written before its invitation completed stored cost 0, fee 0 and VAT 0 - and `figuresAreReproducible`
    // accepts that as a genuine split, because 0 x rate is 0 and 0 x (0 + 0) is 0. The release then reports
    // `unusedBudget`, `feeDifference` and `vatDifference` as zero while the money it hands back is decided by the
    // subtraction `amount - charged`: the total can be right and the breakdown a lie, which is the worst shape for
    // a document a brand files. Gift campaigns are already answered above (they carry no fee rate), so what reaches
    // here is a payment that was priced by the percentage path and says nothing was spent.
    const zeroCost = approved.find((candidate) => candidate.influencerCost === 0 && candidate.amount > 0);
    if (zeroCost) return { kind: 'STORED_ZERO_COST' as const, paymentId: zeroCost.id };
    const rows = await tx
      .select({
        id: schema.settlements.id,
        invitationId: schema.settlements.invitationId,
        amount: schema.settlements.amount,
        status: schema.settlements.status,
        lateAddition: schema.invitations.lateAddition,
        topupPaymentId: schema.invitations.topupPaymentId,
      })
      .from(schema.settlements)
      .innerJoin(schema.invitations, eq(schema.invitations.id, schema.settlements.invitationId))
      .where(and(eq(schema.settlements.campaignId, campaignId), isNull(schema.settlements.reversalOfId), inArray(schema.settlements.status, ['ACCRUED', 'PAYABLE', 'PAID'])));
    // What each agreement actually delivered, read once for the whole close.
    //
    // An accrued row is money the brand paid for an agreement nobody has paid out on yet. Whether the close
    // keeps it or gives it back turns on one fact that is not on the settlement row at all: did she ever submit
    // the work? A row whose invitation has no coverage at all is an agreement nobody performed, so the money
    // is unspent and goes back to the brand through the same release path as any other unused budget. A row
    // whose invitation has a coverage but no approval is a different thing - the work may exist and may still
    // be judged - so it is kept and named as an exception for a person instead of being refunded away.
    const invitationIds = [...new Set(rows.map((row) => row.invitationId))];
    const coverageStatuses = new Map<string, string[]>();
    if (invitationIds.length > 0) {
      const submissions = await tx
        .select({
          invitationId: schema.coverages.invitationId,
          status: schema.coverages.status,
          supersedesId: schema.coverages.supersedesId,
        })
        .from(schema.coverages)
        .where(inArray(schema.coverages.invitationId, invitationIds));
      for (const submission of submissions) {
        const list = coverageStatuses.get(submission.invitationId) ?? [];
        list.push(submission.supersedesId ? `SUPERSEDED:${submission.status}` : submission.status);
        coverageStatuses.set(submission.invitationId, list);
      }
    }
    // Which case a kept accrued row is in, in words a person reads on the exception: the work was submitted and
    // nobody has judged it, or it was judged and sent back and never resubmitted. Anything else - an approved
    // coverage on an accrued row - is a contradiction the close does not resolve by guessing, so it says so.
    const unapprovedCase = (invitationId: string): 'SUBMITTED_NOT_REVIEWED' | 'REJECTED_NOT_RESUBMITTED' | 'OTHER_UNAPPROVED' => {
      const statuses = (coverageStatuses.get(invitationId) ?? []).filter((value) => !value.startsWith('SUPERSEDED:'));
      if (statuses.some((value) => value === 'PENDING' || value === 'REVISION_REQUESTED')) return 'SUBMITTED_NOT_REVIEWED';
      if (statuses.length > 0 && statuses.every((value) => value === 'REJECTED')) return 'REJECTED_NOT_RESUBMITTED';
      return 'OTHER_UNAPPROVED';
    };
    // Which approved payment covered each row. Anything that is not exactly one payment stops the close.
    const covering = (row: { lateAddition: boolean; topupPaymentId: string | null }) => {
      // Exactly one, for the campaign's own payment too. `submit` and `payFromBalance` both refuse to create a
      // second approved payment, but a rule that lives only in those two callers is the same kind of assumption
      // this change exists to stop trusting: two approved campaign payments are answered as ambiguous rather
      // than silently resolved to the newest, because that is a refund decided by sort order.
      if (!row.lateAddition) return campaignPayments.length === 1 ? campaignPayments[0].id : null;
      return approved.some((candidate) => candidate.id === row.topupPaymentId && candidate.kind === 'TOPUP') ? row.topupPaymentId : null;
    };
    const unattributed = rows.filter((row) => covering(row) === null);
    if (unattributed.length > 0) {
      return { kind: 'AMBIGUOUS_ATTRIBUTION' as const, paymentId: payment.id, rows: unattributed.length };
    }
    const sum = (list: { amount: number }[]) => list.reduce((total, row) => total + row.amount, 0);
    // The figures are summed over the payments; every clamp is taken per payment so that one payment that was
    // consumed past its size cannot hide another one's unused money.
    const total = { costPaid: 0, feePaid: 0, vatPaid: 0, settled: 0, accruedAtClose: 0, accruedReturned: 0, feeOnSettled: 0, vatOnSettled: 0, unusedBudget: 0, feeDifference: 0, vatDifference: 0, refundable: 0, budget: 0 };
    // The rows the close acts on by name, gathered while the figures are worked out: the ones whose money goes
    // back (to be voided, so a returned row can never be paid afterwards) and the ones kept as exceptions.
    const returnedRows: { id: string; invitationId: string; amount: number; paymentId: string }[] = [];
    const exceptionRows: { id: string; invitationId: string; amount: number; paymentId: string; unapproved: ReturnType<typeof unapprovedCase> }[] = [];
    for (const paid of approved) {
      const own = rows.filter((row) => covering(row) === paid.id);
      const settledRows = own.filter((row) => row.status === 'PAYABLE' || row.status === 'PAID');
      const accruedRows = own.filter((row) => row.status === 'ACCRUED');
      // Split by whether the work was ever submitted. `accruedAtClose` is the money the close keeps, and it now
      // means only the rows that have a coverage: a row with none is unspent and is returned below.
      const accruedUncovered = accruedRows.filter((row) => !coverageStatuses.has(row.invitationId));
      const accruedCovered = accruedRows.filter((row) => coverageStatuses.has(row.invitationId));
      const settled = sum(settledRows);
      const accruedAtClose = sum(accruedCovered);
      const accruedReturned = sum(accruedUncovered);
      for (const row of accruedUncovered) returnedRows.push({ id: row.id, invitationId: row.invitationId, amount: row.amount, paymentId: paid.id });
      for (const row of accruedCovered) exceptionRows.push({ id: row.id, invitationId: row.invitationId, amount: row.amount, paymentId: paid.id, unapproved: unapprovedCase(row.invitationId) });
      // Whether this row's split could have come out of the pricing path at all. A stored figure no rule
      // reproduces is not a refund or statement input: it is a data incident, and it is named as one below
      // instead of being netted quietly. The class is real - a payment row on this platform carries
      // 2,850 / 250 / 35, where the fee is not the rate times the cost and the VAT is not the rate times
      // cost plus fee, and no version of the pricing code has ever produced that shape.
      const stored = figuresAreReproducible({
        influencerCost: paid.influencerCost,
        serviceFee: paid.serviceFee,
        vatAmount: paid.vatAmount,
        feeRateBp: paid.feeRateBp,
        vatRateBp: paid.vatRateBp,
      });
      // What the brand was charged for influencer cost on this payment, and the fee and VAT that went with
      // it. A reproducible row answers from its own columns: the stored cost is the answer and the stored
      // budget is only the fallback for a payment written before that column existed. A row that fails the
      // test answers from the agreements and the rate in force instead, because the stored split is exactly
      // what cannot be trusted - netting against it told a brand it had 350 unused on a campaign that
      // consumed every pound it paid, and hid the VAT that was never collected.
      const costPaid = stored.ok
        ? (paid.influencerCost ?? paid.budget!)
        : await this.agreedCost(tx, campaignId, { topupPaymentId: paid.kind === 'TOPUP' ? paid.id : null });
      // The fee the brand actually paid, never `amount - budget`: that subtraction folds VAT into the fee the
      // moment a payment carries any, which would report VAT as platform revenue and hand it back as a fee
      // difference. The stored service fee is the answer; the subtraction is only the fallback for a payment
      // written before that column existed.
      const feePaid = stored.ok
        ? (paid.serviceFee ?? paid.amount - costPaid - (paid.vatAmount ?? 0))
        : Math.round((costPaid * paid.feeRateBp!) / 10_000);
      const vatPaid = stored.ok
        ? (paid.vatAmount ?? 0)
        : paid.vatRateBp === null
          ? 0
          : Math.round(((costPaid + feePaid) * paid.vatRateBp) / 10_000);
      // The incident is recorded, not swallowed: the row, the figures it stored, the figures the rule gives
      // and the size of each gap. A number nobody can see is how this survived in the first place, so the
      // shortfall is stated in the audit row rather than clamped away.
      if (!stored.ok) {
        await recordAudit(tx, {
          scope: 'PLATFORM',
          actorUserId: null,
          actorKind: 'SYSTEM',
          action: 'PAYMENT_FIGURES_UNREPRODUCIBLE',
          subjectKind: 'PAYMENT',
          subjectId: paid.id,
          from: {
            influencerCost: paid.influencerCost,
            serviceFee: paid.serviceFee,
            vatAmount: paid.vatAmount,
          },
          to: { influencerCost: costPaid, serviceFee: feePaid, vatAmount: vatPaid },
          metadata: {
            campaignId,
            fields: stored.fields,
            feeShortfall: stored.feeShortfall,
            vatShortfall: stored.vatShortfall,
            amount: paid.amount,
            feeRateBp: paid.feeRateBp,
            vatRateBp: paid.vatRateBp,
          },
        });
      }
      // The fee and the VAT are taken per row and then summed, not worked out on the campaign total. A row is
      // the unit that can be voided, and a void has to give back exactly what that row carried, so the two
      // have to be the same arithmetic or a voided campaign and a closed one would disagree by the rounding.
      const feeOnSettled = settledRows.reduce((acc, row) => acc + rowFee(row.amount, paid.feeRateBp), 0);
      const vatOnSettled = settledRows.reduce((acc, row) => acc + rowVat(row.amount, paid.feeRateBp, paid.vatRateBp), 0);
      // The money the brand gets back is what it paid minus what the payment's participants actually consumed.
      // Written as that subtraction rather than as the three components added up, because the components are a
      // picture of an untouched campaign: once a settlement is voided its fee and VAT have already been
      // returned, and adding the components would hand that share over twice. What a void already gave back
      // is taken off the sum below.
      const charged = settled + feeOnSettled + vatOnSettled + accruedAtClose;
      total.costPaid += costPaid;
      total.feePaid += feePaid;
      total.vatPaid += vatPaid;
      total.settled += settled;
      total.accruedAtClose += accruedAtClose;
      total.accruedReturned += accruedReturned;
      total.feeOnSettled += feeOnSettled;
      total.vatOnSettled += vatOnSettled;
      total.unusedBudget += Math.max(0, costPaid - settled - accruedAtClose);
      total.feeDifference += Math.max(0, feePaid - feeOnSettled);
      // VAT was charged on cost plus fee, so the money a campaign never spent carries VAT the brand does not
      // owe either. Leaving it out was wrong, and it was wrong in the platform's favour.
      total.vatDifference += Math.max(0, vatPaid - vatOnSettled);
      total.refundable += Math.max(0, paid.amount - charged);
      total.budget += paid.budget!;
    }
    const released = Math.max(0, total.refundable - returned);
    const [row] = await tx
      .insert(schema.campaignReleases)
      .values({
        campaignId,
        paymentId: payment.id,
        currency: payment.currency,
        budget: total.budget,
        feeRateBp: payment.feeRateBp!,
        feePaid: total.feePaid,
        settled: total.settled,
        feeOnSettled: total.feeOnSettled,
        unusedBudget: total.unusedBudget,
        feeDifference: total.feeDifference,
        vatRateBp: payment.vatRateBp,
        vatPaid: total.vatPaid,
        vatOnSettled: total.vatOnSettled,
        vatDifference: total.vatDifference,
        returned,
        released,
        accruedAtClose: total.accruedAtClose,
        closedPath,
      })
      .onConflictDoNothing()
      .returning();
    const everyFigureStored = approved.every(
      (paid) =>
        figuresAreReproducible({
          influencerCost: paid.influencerCost,
          serviceFee: paid.serviceFee,
          vatAmount: paid.vatAmount,
          feeRateBp: paid.feeRateBp,
          vatRateBp: paid.vatRateBp,
        }).ok,
    );
    // The money is returned once, so the rows behind it are acted on once. The release row is the guard: a
    // second close finds it by its conflict key and returns ALREADY_RELEASED, and nothing below runs.
    if (row) {
      for (const returned of returnedRows) {
        await this.voidById(
          tx,
          returned.id,
          'No coverage was ever submitted for this agreement, so the campaign close returned this money to the brand wallet instead of paying it out.',
        );
        await recordAudit(tx, {
          scope: 'PLATFORM',
          actorUserId: null,
          actorKind: 'SYSTEM',
          action: 'SETTLEMENT_RETURNED_NO_COVERAGE',
          subjectKind: 'SETTLEMENT',
          subjectId: returned.id,
          from: { status: 'ACCRUED', amount: returned.amount },
          to: { status: 'VOID', returned: returned.amount },
          metadata: { campaignId, paymentId: returned.paymentId, invitationId: returned.invitationId, closedPath, reason: 'NO_COVERAGE_EVER_SUBMITTED' },
        });
      }
      for (const kept of exceptionRows) {
        await recordAudit(tx, {
          scope: 'PLATFORM',
          actorUserId: null,
          actorKind: 'SYSTEM',
          action: 'SETTLEMENT_ACCRUED_WITHOUT_APPROVAL',
          subjectKind: 'SETTLEMENT',
          subjectId: kept.id,
          from: { status: 'ACCRUED', amount: kept.amount },
          to: { status: 'ACCRUED', kept: kept.amount },
          metadata: { campaignId, paymentId: kept.paymentId, invitationId: kept.invitationId, closedPath, exception: kept.unapproved },
        });
      }
    }
    return row
      ? { kind: 'RELEASED' as const, row, figures: everyFigureStored ? ('STORED' as const) : ('DERIVED' as const) }
      : { kind: 'ALREADY_RELEASED' as const };
  }

  /**
   * Pays a row, or a part of it. The one writer for "money sent": the console's mark-paid pays the whole
   * remainder, and a withdrawal pays exactly the part it was approved for.
   *
   * Only a PAYABLE row is matched, so a second attempt answers null instead of paying twice, and an
   * ACCRUED row is refused until the execution axis makes it payable. A row is never paid past its
   * amount, and the row that reaches its amount becomes PAID in the same write.
   */
  /**
   * Why this row cannot be paid, read from the data rather than from the row's own status.
   *
   * A stored `PAYABLE` is a claim, not a fact: a row written before the coverage rule, or written by a path
   * that has since changed, can say payable while the agreements and the coverages say otherwise. Six such
   * rows exist in this database today (seed data: a `PAYABLE` whose only coverage is `REJECTED`), and they
   * are exactly the shape a real stale row would have. A rule that only applies going forward is not a gate,
   * so the moment money would move the three facts are derived again:
   *
   * - the agreement has an approved coverage - every deliverable the invitation names, or one approved
   *   coverage for an invitation that names none (which is every invitation written before that field);
   * - the row's amount is the one the agreements produce;
   * - and the caller keeps the existing rule that a payment never exceeds what is left.
   *
   * A refusal is a sentence a person can act on, and it names the fact that failed rather than a code alone.
   * Nothing is changed as a side effect: the row keeps its status, and the audit row the caller writes is what
   * makes the stale row visible.
   */
  private async whyNotPayable(tx: Handle, row: typeof schema.settlements.$inferSelect) {
    const [invitation] = await tx.select().from(schema.invitations).where(eq(schema.invitations.id, row.invitationId));
    if (!invitation) {
      return { code: 'AGREEMENT_MISSING', message: 'الاتفاق اللي المستحق ده مبني عليه مش موجود، فمش هينفع يتصرف.' };
    }
    const agreed = agreedAmount(invitation);
    if (!agreed) {
      return {
        code: 'AMOUNT_NOT_DERIVABLE',
        message: 'مش قادر أطلع المبلغ المستحق من الاتفاق ده: مفيش عرض مقبول ولا سعر معتمد. راجع الاتفاق قبل الصرف.',
      };
    }
    if (agreed.amount !== row.amount) {
      return {
        code: 'AMOUNT_DOES_NOT_MATCH',
        message: `المبلغ المسجّل (${row.amount}) مش هو اللي الاتفاق بيطلّعه (${agreed.amount}). مش هصرف رقم مش مطابق من غير قرار من حد.`,
      };
    }
    const submissions = await tx
      .select({
        id: schema.coverages.id,
        status: schema.coverages.status,
        deliverableKey: schema.coverages.deliverableKey,
        supersedesId: schema.coverages.supersedesId,
        reviewedAt: schema.coverages.reviewedAt,
      })
      .from(schema.coverages)
      .where(eq(schema.coverages.invitationId, row.invitationId));
    // Only the newest row for a deliverable counts: a superseded row is history, not a decision.
    const replaced = new Set(submissions.map((submission) => submission.supersedesId).filter((value): value is string => Boolean(value)));
    const current = submissions.filter((submission) => !replaced.has(submission.id));
    const named = (invitation.deliverables as unknown as { key?: string }[] | null) ?? [];
    const requiredKeys = Array.isArray(named) ? named.map((item) => item?.key).filter((key): key is string => typeof key === 'string' && key.length > 0) : [];
    const describe = (submission: { status: string; reviewedAt: Date | null } | undefined) => {
      if (!submission) return 'ملها أي تغطية مرفوعة';
      // The date in a sentence a person reads is their own day, not UTC's: a review at half past midnight
      // in Cairo is the next day to the person who made it.
      const when = submission.reviewedAt ? ` بتاريخ ${dateKeyInOperatingZone(submission.reviewedAt)}` : '';
      return `حالتها ${submission.status}${when}`;
    };
    if (requiredKeys.length > 0) {
      const missing = requiredKeys.filter((key) => !current.some((submission) => submission.deliverableKey === key && submission.status === 'APPROVED'));
      if (missing.length > 0) {
        const detail = missing
          .map((key) => `${key}: ${describe(current.find((submission) => submission.deliverableKey === key))}`)
          .join('، ');
        return { code: 'COVERAGE_NOT_APPROVED', message: `فيه تسليمات معتمدة ناقصة، فالمستحق مش قابل للصرف: ${detail}.` };
      }
      return null;
    }
    if (!current.some((submission) => submission.status === 'APPROVED')) {
      return {
        code: 'COVERAGE_NOT_APPROVED',
        message: `مفيش تغطية معتمدة للاتفاق ده (${describe(current[0])})، فالمستحق مش قابل للصرف.`,
      };
    }
    return null;
  }

  /**
   * The pay gate, for a caller about to move money: refuse before anything is written, and leave the refusal on
   * the record.
   *
   * This runs on its own connection, outside the caller's transaction, for one reason: a refusal that is thrown
   * from inside a transaction takes its own audit row down with it, and a stale row that was refused silently is
   * the thing this gate exists to prevent. A row that is not `PAYABLE` is not this method's business - the pay
   * path already answers that - so it returns and lets the caller's own rule speak.
   */
  async assertPayable(settlementId: string) {
    const [row] = await this.db.select().from(schema.settlements).where(eq(schema.settlements.id, settlementId));
    if (!row || row.status !== 'PAYABLE') return;
    const refusal = await this.whyNotPayable(this.db, row);
    if (!refusal) return;
    await recordAudit(this.db, {
      scope: 'PLATFORM',
      actorUserId: null,
      actorKind: 'SYSTEM',
      action: 'SETTLEMENT_PAY_REFUSED',
      subjectKind: 'SETTLEMENT',
      subjectId: settlementId,
      from: { status: row.status, amount: row.amount, paidAmount: row.paidAmount },
      to: { status: row.status, amount: row.amount, paidAmount: row.paidAmount },
      metadata: { reason: refusal.code, message: refusal.message, campaignId: row.campaignId, invitationId: row.invitationId },
    });
    throw new ConflictException({ code: refusal.code, message: refusal.message });
  }

  async pay(
    tx: Handle,
    settlementId: string,
    input: { amount?: number; paidByUserId: string; paymentReference: string | null },
  ) {
    const [before] = await tx.select().from(schema.settlements).where(eq(schema.settlements.id, settlementId));
    if (!before || before.status !== 'PAYABLE') return null;
    // The gate, before any arithmetic: a stored status is a claim, and the data is what decides whether money
    // may move. A refusal leaves the row untouched and is written to the audit trail, so a stale row becomes a
    // visible incident rather than a payment somebody explains later.
    const refusal = await this.whyNotPayable(tx, before);
    // Refused here as a backstop. The audit row cannot be written from inside this transaction - a throw rolls
    // it back with everything else - so the caller runs `assertPayable` first, which records the refusal on its
    // own connection and throws before any money-shaped work begins.
    if (refusal) throw new ConflictException({ code: refusal.code, message: refusal.message });
    const remaining = before.amount - before.paidAmount;
    const amount = input.amount ?? remaining;
    if (amount <= 0 || amount > remaining) return null;
    const fullyPaid = amount === remaining;
    const [row] = await tx
      .update(schema.settlements)
      .set({
        paidAmount: before.paidAmount + amount,
        status: fullyPaid ? 'PAID' : 'PAYABLE',
        // The instant the row became paid in full, not the instant of its last part: a half-paid row
        // has no paid_at, because it has not finished being paid.
        paidAt: fullyPaid ? new Date() : before.paidAt,
        paidByUserId: input.paidByUserId,
        // The reference of the transfer that paid this part. A row paid by two transfers carries the
        // later one; the audit trail holds every transfer with the rows it paid.
        paymentReference: input.paymentReference,
        updatedAt: new Date(),
      })
      .where(and(eq(schema.settlements.id, settlementId), eq(schema.settlements.status, 'PAYABLE')))
      .returning();
    return row ?? null;
  }

  /** Marks a whole payable row paid: the console's one-row, one-payment route. */
  async markPaid(tx: Handle, settlementId: string, input: { paidByUserId: string; paymentReference: string | null }) {
    return this.pay(tx, settlementId, input);
  }

  /** Voids a row by its own id. A paid row is never voided; a correction after payment is a reversal. */
  async voidById(tx: Handle, settlementId: string, reason: string) {
    const [row] = await tx
      .update(schema.settlements)
      .set({ status: 'VOID', voidedAt: new Date(), voidReason: reason, updatedAt: new Date() })
      // A reversal row is the record of a reversal, so it is paid or left, never voided: voiding it would
      // quietly undo the reversal and make the original read as paid again.
      .where(and(eq(schema.settlements.id, settlementId), isNull(schema.settlements.reversalOfId), inArray(schema.settlements.status, ['ACCRUED', 'PAYABLE'])))
      .returning();
    return row ?? null;
  }

  /** Voids a row that will never be paid, with the reason a person reads. A paid row cannot be voided. */
  async void(tx: Handle, invitationId: string, reason: string) {
    const [row] = await tx
      .update(schema.settlements)
      .set({ status: 'VOID', voidedAt: new Date(), voidReason: reason, updatedAt: new Date() })
      .where(and(eq(schema.settlements.invitationId, invitationId), inArray(schema.settlements.status, ['ACCRUED', 'PAYABLE'])))
      .returning();
    return row ?? null;
  }
}
