import { ConflictException, Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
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

    const [campaign] = await tx
      .select({ id: schema.campaigns.id, brandId: schema.campaigns.brandId, currency: schema.campaigns.currency, budget: schema.campaigns.budget })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, invitation.campaignId));
    if (!campaign) throw new ConflictException('Campaign not found');

    const [live] = await tx
      .select({ total: sql<number>`coalesce(sum(${schema.settlements.amount}), 0)::int` })
      .from(schema.settlements)
      .where(and(eq(schema.settlements.campaignId, campaign.id), inArray(schema.settlements.status, ['ACCRUED', 'PAYABLE', 'PAID'])));
    const committed = live?.total ?? 0;
    const budget = campaign.budget ?? 0;
    const remaining = budget - committed;
    if (agreed.amount > remaining) {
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
    const live = rows.filter((row) => row.status !== 'VOID' && row.reversalOfId === null);
    const sum = (list: typeof rows) => list.reduce((total, row) => total + row.amount, 0);
    const budget = campaign.budget ?? 0;
    const committed = sum(live);
    return {
      campaignId,
      currency: campaign.currency,
      budget,
      totals: {
        committed,
        accrued: sum(live.filter((row) => row.status === 'ACCRUED')),
        payable: sum(live.filter((row) => row.status === 'PAYABLE')),
        paid: sum(live.filter((row) => row.status === 'PAID')),
        remaining: budget - committed,
      },
      rows,
    };
  }

  /**
   * Marks one payable row as paid. One row, one payment: the update only matches a PAYABLE row, so a
   * second attempt answers null instead of paying twice, and an ACCRUED row is refused until the
   * execution axis makes it payable. Nothing is partially paid and nothing is edited after the fact.
   */
  async markPaid(tx: Handle, settlementId: string, input: { paidByUserId: string; paymentReference: string | null }) {
    const [row] = await tx
      .update(schema.settlements)
      .set({
        status: 'PAID',
        paidAt: new Date(),
        paidByUserId: input.paidByUserId,
        paymentReference: input.paymentReference,
        updatedAt: new Date(),
      })
      .where(and(eq(schema.settlements.id, settlementId), eq(schema.settlements.status, 'PAYABLE')))
      .returning();
    return row ?? null;
  }

  /** Voids a row by its own id. A paid row is never voided; a correction after payment is a reversal. */
  async voidById(tx: Handle, settlementId: string, reason: string) {
    const [row] = await tx
      .update(schema.settlements)
      .set({ status: 'VOID', voidedAt: new Date(), voidReason: reason, updatedAt: new Date() })
      .where(and(eq(schema.settlements.id, settlementId), inArray(schema.settlements.status, ['ACCRUED', 'PAYABLE'])))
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
