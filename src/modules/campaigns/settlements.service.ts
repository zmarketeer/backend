import { ConflictException, Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';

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
 * these two values are the only ones that mean work was done and seen: the visit was checked in, or the
 * content was approved.
 */
export const DELIVERED_EXECUTION = ['CHECKED_IN', 'CONTENT_APPROVED'] as const;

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
  constructor(@Inject(DB) private readonly db: Db) {}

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
    // A gift-only campaign owes no money. Nothing is written, and nothing is refused.
    if (!agreed) return null;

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
        amountPerInfluencer: schema.campaigns.amountPerInfluencer,
      })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, invitation.campaignId));
    if (!campaign) throw new ConflictException('Campaign not found');

    // A fixed amount per influencer is not a campaign total, and reading it as one refused every
    // agreement: `budget` is null on those campaigns by design, so the ceiling came out as zero and the
    // first acceptance was refused as "remaining budget is 0". The ceiling is the per-influencer amount
    // for that model, and the campaign budget for a campaign total.
    if (campaign.paymentModel === 'PER_INFLUENCER') {
      const ceiling = campaign.amountPerInfluencer ?? 0;
      if (agreed.amount > ceiling) {
        throw new ConflictException({
          code: 'SETTLEMENT_EXCEEDS_PER_INFLUENCER',
          message: `This campaign pays ${ceiling} ${campaign.currency} per influencer and this agreement is ${agreed.amount} ${campaign.currency}`,
          remaining: ceiling,
          amount: agreed.amount,
          currency: campaign.currency,
        });
      }
    }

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
        reversalOfId: schema.settlements.reversalOfId,
      })
      .from(schema.settlements)
      .innerJoin(schema.influencers, eq(schema.influencers.id, schema.settlements.influencerId))
      .where(eq(schema.settlements.campaignId, campaignId))
      .orderBy(asc(schema.settlements.agreedAt));
    // An agreement is one original row. A reversal is another row pointing at a paid original, so it is
    // owed again without being a second agreement: it counts toward payable and never toward committed.
    const originals = rows.filter((row) => row.status !== 'VOID' && row.reversalOfId === null);
    const reversed = new Set(rows.filter((row) => row.status !== 'VOID' && row.reversalOfId !== null).map((row) => row.reversalOfId as string));
    const sum = (list: typeof rows) => list.reduce((total, row) => total + row.amount, 0);
    const budget = campaign.budget ?? 0;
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
        remaining: budget - committed,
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
  async release(tx: Handle, campaignId: string, closedPath: 'BRAND_COMPLETED' | 'ADMIN_COMPLETED' | 'BRAND_CANCELED' | 'ADMIN_CANCELED') {
    const [payment] = await tx
      .select()
      .from(schema.campaignPayments)
      .where(and(eq(schema.campaignPayments.campaignId, campaignId), eq(schema.campaignPayments.status, 'APPROVED')))
      .orderBy(desc(schema.campaignPayments.submittedAt))
      .limit(1);
    if (!payment) return { kind: 'NO_PAYMENT' as const };
    // A payment from before the budget was stored cannot be netted without guessing it.
    if (payment.budget === null) return { kind: 'NO_BUDGET' as const, paymentId: payment.id };
    // A gift payment carries no percentage, because the percentage never priced it: the country's gift fee
    // did. There is no budget-and-fee split to make, so the release says so by name instead of dividing by
    // a rate that does not exist.
    if (payment.feeRateBp === null) return { kind: 'GIFT_PAYMENT' as const, paymentId: payment.id };
    const rows = await tx
      .select({ amount: schema.settlements.amount, status: schema.settlements.status })
      .from(schema.settlements)
      .where(and(eq(schema.settlements.campaignId, campaignId), isNull(schema.settlements.reversalOfId), inArray(schema.settlements.status, ['ACCRUED', 'PAYABLE', 'PAID'])));
    const sum = (status: string[]) => rows.filter((row) => status.includes(row.status)).reduce((total, row) => total + row.amount, 0);
    const settled = sum(['PAYABLE', 'PAID']);
    const accruedAtClose = sum(['ACCRUED']);
    const feePaid = payment.amount - payment.budget;
    const feeOnSettled = Math.round((settled * payment.feeRateBp) / 10_000);
    const unusedBudget = Math.max(0, payment.budget - settled - accruedAtClose);
    const feeDifference = Math.max(0, feePaid - feeOnSettled);
    const [row] = await tx
      .insert(schema.campaignReleases)
      .values({
        campaignId,
        paymentId: payment.id,
        currency: payment.currency,
        budget: payment.budget,
        feeRateBp: payment.feeRateBp,
        feePaid,
        settled,
        feeOnSettled,
        unusedBudget,
        feeDifference,
        released: unusedBudget + feeDifference,
        accruedAtClose,
        closedPath,
      })
      .onConflictDoNothing()
      .returning();
    return row ? { kind: 'RELEASED' as const, row } : { kind: 'ALREADY_RELEASED' as const };
  }

  /**
   * Pays a row, or a part of it. The one writer for "money sent": the console's mark-paid pays the whole
   * remainder, and a withdrawal pays exactly the part it was approved for.
   *
   * Only a PAYABLE row is matched, so a second attempt answers null instead of paying twice, and an
   * ACCRUED row is refused until the execution axis makes it payable. A row is never paid past its
   * amount, and the row that reaches its amount becomes PAID in the same write.
   */
  async pay(
    tx: Handle,
    settlementId: string,
    input: { amount?: number; paidByUserId: string; paymentReference: string | null },
  ) {
    const [before] = await tx.select().from(schema.settlements).where(eq(schema.settlements.id, settlementId));
    if (!before || before.status !== 'PAYABLE') return null;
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
