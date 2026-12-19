import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';
import { recordAudit } from '../platform/audit.service.js';
import type { Executor } from '../notifications/notifications.service.js';

/** How many entries one wallet screen draws at once. */
export const ENTRY_LIMIT = 200;

/** A database handle, so every write here can join the transaction that moved the money. */
type Handle = Db;

export type BrandLedgerKindValue = (typeof schema.brandLedgerKind.enumValues)[number];

/** The platform's fee on one settlement row, at the rate stored on that campaign's payment. */
export const rowFee = (amount: number, feeRateBp: number | null) =>
  Math.round((amount * (feeRateBp ?? 0)) / 10_000);

/**
 * VAT on one settlement row.
 *
 * Charged on cost plus fee, which is Ahmed's rule and the one `vatBase` encodes: 10,000 cost, 10% fee,
 * 14% VAT is 12,540, and that is only true when the fee is inside the base. It is computed per row rather
 * than on the campaign total because a row is the unit that can be voided, and a void has to give back
 * exactly what that row carried.
 */
export const rowVat = (amount: number, feeRateBp: number | null, vatRateBp: number | null) =>
  Math.round(((amount + rowFee(amount, feeRateBp)) * (vatRateBp ?? 0)) / 10_000);

/** Which way each kind moves the money. The kind carries the direction; the amount is always positive. */
const SIGN: Record<BrandLedgerKindValue, 1 | -1> = {
  TRANSFER_IN: 1,
  RELEASE: 1,
  RETURN: 1,
  SPEND: -1,
  REFUND: -1,
};

export type BrandWalletFigure = {
  currency: string;
  received: number;
  spent: number;
  released: number;
  returned: number;
  refunded: number;
  available: number;
};

/**
 * The brand's wallet: what came in, what it spent, what came back, and what support sent back to a bank.
 *
 * There is no balance column, here or in the table. Every figure is read from the rows each time it is
 * asked for, which is the only way the wallet and the ledger cannot disagree: a stored balance is a second
 * answer to the same question, and two answers drift.
 *
 * The two movements that must happen exactly once are enforced by unique indexes in the migration rather
 * than by a check here, so a retried request or two people pressing at the same moment cannot credit the
 * same money twice.
 */
@Injectable()
export class BrandLedgerService {
  constructor(@Inject(DB) private readonly db: Db) {}

  /** The approved payment a campaign was funded by, if it has one. A campaign nobody paid for has none. */
  async paidPayment(exec: Executor, campaignId: string) {
    const [payment] = await exec
      .select()
      .from(schema.campaignPayments)
      .where(and(eq(schema.campaignPayments.campaignId, campaignId), eq(schema.campaignPayments.status, 'APPROVED'), eq(schema.campaignPayments.kind, 'CAMPAIGN')))
      .orderBy(desc(schema.campaignPayments.submittedAt))
      .limit(1);
    return payment ?? null;
  }

  /**
   * The approved payment that covered one invitation: the campaign's own payment, or the top-up a late addition
   * was attached to. A late row whose top-up is not an approved payment of this campaign is not attributed to
   * anything, and the caller must stop rather than choose.
   */
  async paymentCovering(exec: Executor, campaignId: string, invitationId: string) {
    const [invitation] = await exec
      .select({ lateAddition: schema.invitations.lateAddition, topupPaymentId: schema.invitations.topupPaymentId })
      .from(schema.invitations)
      .where(eq(schema.invitations.id, invitationId));
    if (!invitation || !invitation.lateAddition) return this.paidPayment(exec, campaignId);
    if (!invitation.topupPaymentId) return undefined;
    const [payment] = await exec
      .select()
      .from(schema.campaignPayments)
      .where(
        and(
          eq(schema.campaignPayments.id, invitation.topupPaymentId),
          eq(schema.campaignPayments.campaignId, campaignId),
          eq(schema.campaignPayments.status, 'APPROVED'),
          eq(schema.campaignPayments.kind, 'TOPUP'),
        ),
      );
    return payment ?? undefined;
  }

  /**
   * What voided settlements on this campaign have already given back to the wallet.
   *
   * The release subtracts this, because the money is already in the brand's hands: without it a campaign
   * whose invitation was voided would hand the same amount back twice, once at the void and once at the
   * close.
   */
  async returnedForCampaign(exec: Executor, campaignId: string): Promise<number> {
    const rows = await exec
      .select({ amount: schema.brandLedgerEntries.amount })
      .from(schema.brandLedgerEntries)
      .where(and(eq(schema.brandLedgerEntries.campaignId, campaignId), eq(schema.brandLedgerEntries.kind, 'RETURN')));
    return rows.reduce((total, row) => total + row.amount, 0);
  }

  private async write(tx: Handle, entry: {
    brandId: string;
    currency: string;
    kind: BrandLedgerKindValue;
    amount: number;
    campaignId?: string | null;
    paymentId?: string | null;
    settlementId?: string | null;
    reason: string;
    externalRef?: string | null;
    actorUserId?: string | null;
  }) {
    if (entry.amount <= 0) return null;
    const [row] = await tx
      .insert(schema.brandLedgerEntries)
      .values({
        brandId: entry.brandId,
        currency: entry.currency,
        kind: entry.kind,
        amount: entry.amount,
        campaignId: entry.campaignId ?? null,
        paymentId: entry.paymentId ?? null,
        settlementId: entry.settlementId ?? null,
        reason: entry.reason,
        externalRef: entry.externalRef ?? null,
        actorUserId: entry.actorUserId ?? null,
      })
      // The unique indexes are the guard, so a repeated write is a no-op rather than a second credit.
      .onConflictDoNothing()
      .returning();
    return row ?? null;
  }

  /** The brand's transfer arrived and was approved: the money is in, and the wallet says so once. */
  async creditTransfer(tx: Handle, entry: {
    brandId: string;
    currency: string;
    amount: number;
    campaignId: string;
    paymentId: string;
    reason: string;
    externalRef?: string | null;
    actorUserId?: string | null;
  }) {
    return this.write(tx, { ...entry, kind: 'TRANSFER_IN' });
  }

  /**
   * A campaign was paid for out of the brand's money: the transfer that funded it, or the balance it was
   * bought with, is now committed to that campaign.
   *
   * Written beside the transfer in the same transaction, so the wallet never shows a brand's payment as
   * spendable while the campaign it was made for is still open.
   */
  async debitSpend(tx: Handle, entry: {
    brandId: string;
    currency: string;
    amount: number;
    campaignId: string;
    paymentId: string;
    reason: string;
  }) {
    return this.write(tx, { ...entry, kind: 'SPEND' });
  }

  /**
   * A campaign closed and gives back what it never spent.
   *
   * The amount is the release row's own `released`, so the wallet and the row that explains it can never
   * say different numbers.
   */
  async creditRelease(tx: Handle, entry: {
    brandId: string;
    currency: string;
    amount: number;
    campaignId: string;
    paymentId: string;
    reason: string;
  }) {
    return this.write(tx, { ...entry, kind: 'RELEASE' });
  }

  /**
   * The platform sends a brand's remaining balance back to its bank account, by hand, after a closure review.
   *
   * The kind is REFUND - money leaving the platform - and the person who moved it is named in `actorUserId`,
   * never left null: a manual return without a name is a number that appeared. `externalRef` is the transfer's
   * own reference and `reason` is the method agreed with the client, in words the brand will read on its wallet.
   */
  async creditRefund(tx: Handle, entry: {
    brandId: string;
    currency: string;
    amount: number;
    reason: string;
    actorUserId: string;
    externalRef?: string | null;
  }) {
    return this.write(tx, { ...entry, kind: 'REFUND' });
  }

  /**
   * A settlement row was voided, so its money comes back now rather than at the campaign's close.
   *
   * The amount is the row plus the fee and the VAT that were charged on it: all three were part of what the
   * brand paid for that row, and all three stop being owed the moment the row stops being owed.
   *
   * A campaign that was never paid for returns nothing: there is no money in the wallet to give back, and
   * the row simply drops out of what the campaign ever charged.
   */
  async creditReturn(tx: Handle, entry: { settlementId: string; reason: string; actorUserId?: string | null }) {
    const [row] = await tx
      .select({
        id: schema.settlements.id,
        campaignId: schema.settlements.campaignId,
        invitationId: schema.settlements.invitationId,
        brandId: schema.settlements.brandId,
        amount: schema.settlements.amount,
        currency: schema.settlements.currency,
      })
      .from(schema.settlements)
      .where(eq(schema.settlements.id, entry.settlementId));
    if (!row) return null;
    // Netted against the payment that covered this row, at that payment's rates. `undefined` means the row
    // belongs to a top-up that is not an approved payment of this campaign: returning nothing would quietly
    // keep the brand's money, and returning at another payment's rates would be a guess, so the void stops.
    const payment = await this.paymentCovering(tx as Executor, row.campaignId, row.invitationId);
    if (payment === undefined) {
      throw new ConflictException({ code: 'PAYMENT_ATTRIBUTION_AMBIGUOUS', message: 'This settlement cannot be matched to one approved payment, so what it returns cannot be worked out' });
    }
    if (!payment) return null;
    const amount = row.amount + rowFee(row.amount, payment.feeRateBp) + rowVat(row.amount, payment.feeRateBp, payment.vatRateBp);
    return this.write(tx, {
      brandId: row.brandId,
      currency: row.currency,
      kind: 'RETURN',
      amount,
      campaignId: row.campaignId,
      paymentId: payment.id,
      settlementId: row.id,
      reason: entry.reason,
      actorUserId: entry.actorUserId ?? null,
    });
  }

  /**
   * Every currency's figures, from the rows themselves.
   *
   * Never summed across currencies: a campaign is paid in its own currency and nothing on this platform
   * converts, so one total over two currencies would be a number with an invented exchange rate behind it.
   */
  async figures(exec: Executor, brandId: string): Promise<BrandWalletFigure[]> {
    const rows = await exec
      .select({ currency: schema.brandLedgerEntries.currency, kind: schema.brandLedgerEntries.kind, amount: schema.brandLedgerEntries.amount })
      .from(schema.brandLedgerEntries)
      .where(eq(schema.brandLedgerEntries.brandId, brandId));
    const byCurrency = new Map<string, BrandWalletFigure>();
    for (const row of rows) {
      const figure = byCurrency.get(row.currency) ?? {
        currency: row.currency, received: 0, spent: 0, released: 0, returned: 0, refunded: 0, available: 0,
      };
      if (row.kind === 'TRANSFER_IN') figure.received += row.amount;
      if (row.kind === 'SPEND') figure.spent += row.amount;
      if (row.kind === 'RELEASE') figure.released += row.amount;
      if (row.kind === 'RETURN') figure.returned += row.amount;
      if (row.kind === 'REFUND') figure.refunded += row.amount;
      byCurrency.set(row.currency, figure);
    }
    return [...byCurrency.values()]
      .map((figure) => ({
        ...figure,
        // One arithmetic for the balance, in the one place it is read: the sum of the rows, with the
        // direction each kind carries. A negative cannot happen unless a write was wrong, and the screen
        // shows zero rather than a number that would read as money the brand owes the platform.
        available: Math.max(0, rows
          .filter((row) => row.currency === figure.currency)
          .reduce((total, row) => total + SIGN[row.kind] * row.amount, 0)),
      }))
      .sort((a, b) => a.currency.localeCompare(b.currency));
  }


  /**
   * Support returns money to the brand's bank account.
   *
   * This is the only door out of a brand's balance, and it is a person's decision, not a request the brand
   * makes: a brand cannot withdraw, it can only spend on campaigns, and a brand that ends its contract asks
   * support, who makes the transfer and records it here.
   *
   * Three guards, all in the same transaction as the decision:
   * - it cannot take more than the wallet actually holds, read from the rows while the brand is locked, so
   *   two admins pressing at the same moment cannot both pass the check;
   * - the same transfer reference cannot be recorded twice, which is the database's job, not a check's;
   * - the bank reference is required, because a refund with no transfer behind it is money leaving on
   *   somebody's word.
   */
  async refund(brandId: string, adminUserId: string, input: { amount: number; currency: string; bankReference: string; reason: string }) {
    const amount = Math.round(input.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new BadRequestException('A refund has to be a positive amount');
    if (!input.bankReference.trim()) throw new BadRequestException('A refund needs the bank reference of the transfer that was made');
    return this.db.transaction(async (tx) => {
      const [brand] = await tx.select({ id: schema.brands.id }).from(schema.brands).where(eq(schema.brands.id, brandId)).for('update');
      if (!brand) throw new NotFoundException('Brand not found');
      const figures = await this.figures(tx as Executor, brandId);
      const wallet = figures.find((figure) => figure.currency === input.currency);
      const available = wallet?.available ?? 0;
      if (amount > available) {
        throw new ConflictException({
          code: 'REFUND_EXCEEDS_BALANCE',
          message: `The brand's ${input.currency} balance is ${available} and this refund is ${amount}`,
          available,
          amount,
          currency: input.currency,
        });
      }
      const entry = await this.write(tx, {
        brandId,
        currency: input.currency,
        kind: 'REFUND',
        amount,
        reason: input.reason,
        externalRef: input.bankReference.trim(),
        actorUserId: adminUserId,
      });
      if (!entry) {
        throw new ConflictException({
          code: 'REFUND_ALREADY_RECORDED',
          message: 'A refund with this bank reference is already recorded against this brand',
          bankReference: input.bankReference.trim(),
        });
      }
      await recordAudit(tx, {
        scope: 'PLATFORM',
        actorUserId: adminUserId,
        action: 'BRAND_REFUNDED',
        subjectKind: 'BRAND',
        subjectId: brandId,
        from: { available },
        to: { amount, currency: input.currency, bankReference: input.bankReference.trim() },
        metadata: { reason: input.reason, entryId: entry.id, availableAfter: available - amount },
      });
      return { entry, available, availableAfter: available - amount };
    });
  }

  /** The brand's wallet as the portal reads it: the figures per currency, never a single total. */
  async read(brandId: string) {
    return { currencies: await this.figures(this.db, brandId) };
  }

  /** The list behind those figures. A screen's count, not a record's. */
  async list(brandId: string, limit = ENTRY_LIMIT) {
    return this.entries(this.db, brandId, limit);
  }

  /**
   * The wallet as one list, newest first: what came in, what was spent, what came back, and why.
   *
   * Each row carries the campaign it belongs to, so a brand can put a release beside the campaign that
   * released it without opening anything.
   */
  async entries(exec: Executor, brandId: string, limit: number) {
    const rows = await exec
      .select({
        id: schema.brandLedgerEntries.id,
        kind: schema.brandLedgerEntries.kind,
        amount: schema.brandLedgerEntries.amount,
        currency: schema.brandLedgerEntries.currency,
        reason: schema.brandLedgerEntries.reason,
        externalRef: schema.brandLedgerEntries.externalRef,
        occurredAt: schema.brandLedgerEntries.occurredAt,
        campaignId: schema.brandLedgerEntries.campaignId,
        campaignName: schema.campaigns.name,
        settlementId: schema.brandLedgerEntries.settlementId,
      })
      .from(schema.brandLedgerEntries)
      .leftJoin(schema.campaigns, eq(schema.campaigns.id, schema.brandLedgerEntries.campaignId))
      .where(eq(schema.brandLedgerEntries.brandId, brandId))
      .orderBy(desc(schema.brandLedgerEntries.occurredAt), desc(schema.brandLedgerEntries.id))
      .limit(limit);
    return {
      items: rows.map((row) => ({ ...row, direction: SIGN[row.kind] === 1 ? ('IN' as const) : ('OUT' as const) })),
    };
  }
}
