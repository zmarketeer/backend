import { ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { endOfDayOn } from '../../common/local-day.js';
import { DB, schema, type Db } from '../../db/db.js';
import { invoiceNumber, taxOf } from './statement.js';
import { SettlementsService } from '../campaigns/settlements.service.js';
import { InfluencersService } from '../influencers/influencers.service.js';
import { NotificationsService, type Executor } from '../notifications/notifications.service.js';
import { withdrawalDecidedRows, withdrawalRequestedRows } from '../notifications/emitters.js';
import { recordAudit } from '../platform/audit.service.js';
import { GuaranteeService, hoursInForceAt } from '../platform/guarantee.service.js';
import { SettingsService } from '../platform/settings.service.js';
import { WITHDRAWAL_METHODS } from './wallet.schema.js';
import type {
  CurrencyFigures,
  addPayoutMethodSchema,
  approveWithdrawalSchema,
  rejectWithdrawalSchema,
  requestWithdrawalSchema,
  savedDestinationSchema,
} from './wallet.schema.js';

/** The campaign states in which her statement is a frozen document rather than a live view. */
const CLOSED_CAMPAIGN_STATUSES = ['COMPLETED', 'CANCELED'];

/** How many requests one wallet screen draws at once. The count is a screen's, not a record's. */
/** The defaults live in the settings schema; these names stay so the call sites read the same. */

/** How many saved destinations the withdraw screen offers. A screen's count, not a record's. */


/** Enough of a value to recognise it, not enough to read it off someone's shoulder. */
const mask = (value: string, keepStart: number, keepEnd: number) => {
  const hidden = value.length - keepStart - keepEnd;
  if (hidden <= 0) return value;
  return `${value.slice(0, keepStart)}${'•'.repeat(hidden)}${value.slice(value.length - keepEnd)}`;
};

/**
 * A destination as the screen prints it, by rail: an IBAN keeps its country prefix and its last four
 * digits, an InstaPay handle its first character and its domain, a wallet number its prefix and its last
 * three digits. Each is what she would recognise, and none of them is the whole thing.
 */
export const maskedDestination = (row: {
  method: string;
  iban: string | null;
  instapayAddress: string | null;
  walletPhone: string | null;
}) => {
  if (row.method === 'BANK_TRANSFER' && row.iban) return mask(row.iban, 4, 4);
  if (row.method === 'INSTAPAY' && row.instapayAddress) {
    const at = row.instapayAddress.indexOf('@');
    return at > 0 ? `${row.instapayAddress.slice(0, 1)}•••${row.instapayAddress.slice(at)}` : mask(row.instapayAddress, 1, 0);
  }
  if (row.walletPhone) return mask(row.walletPhone, 4, 3);
  return '';
};

/**
 * What makes two requests the same destination, so the screen offers it once.
 *
 * The rail plus the number, and nothing else: the provider list left the withdraw screen on 11 December,
 * so a provider in this key would split one wallet number into as many destinations as it was ever
 * stored with, and the screen would offer her the same number twice.
 */
const destinationKey = (row: { method: string; iban: string | null; instapayAddress: string | null; walletPhone: string | null }) =>
  `${row.method}|${row.iban ?? row.instapayAddress ?? row.walletPhone ?? ''}`;

/**
 * The influencer wallet: what the settlement ledger owes her, what she can ask for, and the requests
 * that take it out.
 *
 * There is no balance column anywhere, on purpose. Every figure is read from the ledger's rows each
 * time it is asked for: `available` is the payable remainder on campaigns the brand has paid for, minus
 * the amounts open requests are holding. That is the only way the wallet and the ledger cannot drift,
 * and it is why a rejection needs no compensating write: dropping the reservation gives the amount back
 * because the amount was never moved out of the ledger in the first place.
 *
 * What a withdrawal does move is the ledger's own paid_amount, at approval, once an admin has made the
 * transfer. Approving is the single writer of "this money went out".
 */
@Injectable()
export class WalletService {
  private readonly logger = new Logger(WalletService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly influencers: InfluencersService,
    private readonly settings: SettingsService,
    private readonly guarantee: GuaranteeService,
    private readonly ledger: SettlementsService,
    private readonly notifications: NotificationsService,
  ) {}

  /**
   * Which of these campaigns the brand has actually paid the platform for. That is the gate on a
   * withdrawal: work delivered on a campaign the brand has not paid for is money the ledger owes and the
   * platform cannot send yet.
   *
   * Read as its own query rather than as a subquery in the rows above, because a column written inside a
   * `sql` template renders unqualified when the select has no join, and `"campaign_id" = "campaign_id"`
   * compares a column to itself: the gate then answers yes for every row the moment any campaign has
   * been paid. One query here cannot be wrong that way.
   */
  private async paidCampaigns(exec: Executor, campaignIds: string[]) {
    if (campaignIds.length === 0) return new Set<string>();
    const rows = await exec
      .selectDistinct({ campaignId: schema.campaignPayments.campaignId })
      .from(schema.campaignPayments)
      .where(and(eq(schema.campaignPayments.status, 'APPROVED'), inArray(schema.campaignPayments.campaignId, campaignIds)));
    return new Set(rows.map((row) => row.campaignId));
  }

  /**
   * When each campaign's money is released: its last day's end, plus the guarantee period that was in
   * force at that end.
   *
   * The end comes from the campaign's own `ends_on` column, which is a date the brand set, not something
   * derived from visit slots: deleting a slot cannot move it. The end of that day is read on the
   * platform's own clock, the same one invoice numbers use, which for a Saudi campaign is at most an hour
   * later than the branch's own midnight and therefore holds the money slightly longer rather than less.
   *
   * The hours are read as of the campaign's end, never as of now, so an admin changing the period cannot
   * freeze money that was already withdrawable or release money early.
   *
   * A campaign with no end date maps to null, which the caller treats as not released yet.
   */
  private async releaseInstants(exec: Executor, campaignIds: string[]) {
    const out = new Map<string, Date | null>();
    if (campaignIds.length === 0) return out;
    const [rows, periods] = await Promise.all([
      exec
        .select({ id: schema.campaigns.id, endsOn: schema.campaigns.endsOn })
        .from(schema.campaigns)
        .where(inArray(schema.campaigns.id, campaignIds)),
      this.guarantee.periods(exec),
    ]);
    for (const row of rows) {
      if (!row.endsOn) {
        out.set(row.id, null);
        continue;
      }
      const endedAt = endOfDayOn('EG', row.endsOn);
      out.set(row.id, new Date(endedAt.getTime() + hoursInForceAt(periods, endedAt) * 60 * 60 * 1000));
    }
    return out;
  }

  /**
   * Every currency's figures, from the rows themselves.
   *
   * A row is counted once: a reversal row is money owed again for an agreement already counted, so the
   * original it reverses stops counting as paid and the reversal counts as owed. Voided rows owe
   * nothing and keep whatever was already paid against them, because that money left.
   */
  private async figures(exec: Executor, influencerId: string, minimumWithdrawal: number): Promise<CurrencyFigures[]> {
    const rows = await exec
      .select({
        id: schema.settlements.id,
        currency: schema.settlements.currency,
        amount: schema.settlements.amount,
        paidAmount: schema.settlements.paidAmount,
        status: schema.settlements.status,
        reversalOfId: schema.settlements.reversalOfId,
        campaignId: schema.settlements.campaignId,
      })
      .from(schema.settlements)
      .where(eq(schema.settlements.influencerId, influencerId));

    // The brand's side of the deal, and the campaign's own end, resolved once for the campaigns these
    // rows belong to.
    const campaignIds = [...new Set(rows.map((row) => row.campaignId))];
    const paid = await this.paidCampaigns(exec, campaignIds);
    const releases = await this.releaseInstants(exec, campaignIds);

    const reservations = await exec
      .select({
        currency: schema.withdrawals.currency,
        reserved: sql<number>`coalesce(sum(${schema.withdrawals.amount}), 0)::int`,
      })
      .from(schema.withdrawals)
      .where(and(eq(schema.withdrawals.influencerId, influencerId), eq(schema.withdrawals.status, 'REQUESTED')))
      .groupBy(schema.withdrawals.currency);

    const wallets = new Map<string, CurrencyFigures>();
    const walletFor = (currency: string): CurrencyFigures => {
      const found = wallets.get(currency);
      if (found) return found;
      const fresh: CurrencyFigures = {
        currency,
        available: 0,
        payable: 0,
        reserved: 0,
        held: 0,
        awaitingBrandPayment: 0,
        accrued: 0,
        paid: 0,
        minimumWithdrawal,
      };
      wallets.set(currency, fresh);
      return fresh;
    };

    const now = Date.now();
    const reversed = new Set(
      rows.filter((row) => row.reversalOfId !== null && row.status !== 'VOID').map((row) => row.reversalOfId as string),
    );
    for (const row of rows) {
      const wallet = walletFor(row.currency);
      if (!reversed.has(row.id)) wallet.paid += row.paidAmount;
      if (row.status === 'PAYABLE') {
        const open = row.amount - row.paidAmount;
        if (paid.has(row.campaignId)) {
          wallet.payable += open;
          // Two gates: the line is payable (the brand paid, which is what put it in this branch), and the
          // campaign ended more than the hold ago. A campaign with no end date never passes the second
          // gate, so no money leaves on a close nobody can see.
          const releaseAt = releases.get(row.campaignId) ?? null;
          if (releaseAt === null || now < releaseAt.getTime()) wallet.held += open;
        } else wallet.awaitingBrandPayment += open;
      }
      if (row.status === 'ACCRUED' && row.reversalOfId === null) wallet.accrued += row.amount;
    }
    for (const reservation of reservations) walletFor(reservation.currency).reserved += reservation.reserved;

    return [...wallets.values()]
      .map((wallet) => ({
        ...wallet,
        // Money inside its hold is not available, and a row voided after a request was made can leave the
        // reservation larger than what is payable. The screen shows zero rather than a negative balance,
        // and `held` and `reserved` beside it say why.
        available: Math.max(0, wallet.payable - wallet.held - wallet.reserved),
      }))
      .sort((a, b) => a.currency.localeCompare(b.currency));
  }

  /** Her wallet: one entry per currency, never a total, and the floor the platform has set. */
  async read(userId: string) {
    const me = await this.influencers.requireByUserId(userId);
    const minimumWithdrawal = (await this.settings.get('wallet')).minimumWithdrawal;
    const currencies = await this.figures(this.db, me.id, minimumWithdrawal);
    // One map per currency the wallet holds: the withdraw screen shows what each rail charges before anyone commits,
    // and a null is a rail nobody has priced rather than a rail that is free.
    const withFees = await Promise.all(
      currencies.map(async (entry) => ({ ...entry, withdrawalFees: await this.fees(entry.currency) })),
    );
    return { currencies: withFees, minimumWithdrawal };
  }

  /** Her own requests, newest first, every state: a request that was refused is still her record of it. */
  async history(userId: string) {
    const limits = await this.settings.get('wallet');
    const me = await this.influencers.requireByUserId(userId);
    return this.db
      .select({
        id: schema.withdrawals.id,
        currency: schema.withdrawals.currency,
        amount: schema.withdrawals.amount,
        method: schema.withdrawals.method,
        iban: schema.withdrawals.iban,
        instapayAddress: schema.withdrawals.instapayAddress,
        walletPhone: schema.withdrawals.walletPhone,
        status: schema.withdrawals.status,
        requestedAt: schema.withdrawals.requestedAt,
        decidedAt: schema.withdrawals.decidedAt,
        transferReference: schema.withdrawals.transferReference,
        decisionReason: schema.withdrawals.decisionReason,
      })
      .from(schema.withdrawals)
      .where(eq(schema.withdrawals.influencerId, me.id))
      .orderBy(desc(schema.withdrawals.requestedAt))
      .limit(limits.historyLimit);
  }

  /**
   * Asks for a withdrawal. The request itself is the reservation: while it is REQUESTED its amount is
   * held against the wallet, which is what stops the same money being asked for twice.
   *
   * The lock on her profile is what makes that true when two requests arrive together: without it both
   * would read the same available figure, both would pass, and both would be reserved.
   */
  /**
   * What each rail charges to withdraw this currency. Zero where nobody has priced it: free is the default, and it is
   * a number the screen can print rather than a gap it has to interpret.
   *
   * Read as one map rather than one query per method: the withdraw screen draws three rows, and a fee is a fact the
   * screen shows before the person commits, not something it discovers after.
   */
  async fees(currency: string): Promise<Record<(typeof WITHDRAWAL_METHODS)[number], number>> {
    const rows = await this.db
      .select({ method: schema.withdrawalMethodFees.method, feeAmount: schema.withdrawalMethodFees.feeAmount })
      .from(schema.withdrawalMethodFees)
      .where(eq(schema.withdrawalMethodFees.currency, currency.toUpperCase()));
    const byMethod = new Map(rows.map((row) => [row.method, row.feeAmount]));
    // A rail with no row is free, not unknown: the platform charges nothing on it, and zero is a real number rather
    // than a gap. The column's own default is zero, so a row that exists and a row that does not mean the same thing.
    return Object.fromEntries(WITHDRAWAL_METHODS.map((method) => [method, byMethod.get(method) ?? 0])) as Record<
      (typeof WITHDRAWAL_METHODS)[number],
      number
    >;
  }

  async request(userId: string, body: z.infer<typeof requestWithdrawalSchema>) {
    const me = await this.influencers.requireByUserId(userId);
    const currency = body.currency.toUpperCase();
    // A saved method is the rail: the row it names is read here, so a request can never carry a rail that
    // belongs to someone else, and the form does not have to retype what she already saved.
    const saved = body.payoutMethodId ? await this.requirePayoutMethod(me.id, body.payoutMethodId) : null;
    const rail = saved
      ? {
          method: saved.method,
          iban: saved.method === 'BANK_TRANSFER' ? saved.iban : null,
          instapayAddress: saved.method === 'INSTAPAY' ? saved.instapayAddress : null,
          walletProvider: saved.method === 'WALLET' ? saved.walletProvider : null,
          walletPhone: saved.method === 'WALLET' ? saved.walletPhone : null,
        }
      : {
          method: body.method as (typeof schema.withdrawalMethod.enumValues)[number],
          iban: body.method === 'BANK_TRANSFER' ? (body.iban ?? null) : null,
          instapayAddress: body.method === 'INSTAPAY' ? (body.instapayAddress ?? null) : null,
          walletProvider: body.method === 'WALLET' ? (body.walletProvider ?? null) : null,
          walletPhone: body.method === 'WALLET' ? (body.walletPhone ?? null) : null,
        };
    const { minimumWithdrawal } = await this.settings.get('wallet');
    // The rail's charge, for the currency being withdrawn rather than for the country she lives in: today the two are
    // the same value by three independent constraints, and reading the money's currency is the only version that
    // survives a second currency arriving. A fee nobody configured is not a fee of zero.
    const feeAmount = (await this.fees(currency))[rail.method as (typeof WITHDRAWAL_METHODS)[number]];
    // What lands must be a number the person was shown, and it must be more than nothing: the floor alone would let
    // someone withdraw exactly the minimum and receive zero.
    const netAmount = body.amount - feeAmount;
    if (netAmount <= 0) {
      throw new ConflictException({
        code: 'WITHDRAWAL_NET_NOT_POSITIVE',
        message: `الرسوم ${feeAmount} ${currency}، فالمبلغ ${body.amount} ${currency} مش هيفضل منه حاجة توصلك.`,
        amount: body.amount,
        feeAmount,
        netAmount,
        currency,
      });
    }
    // A fee that moved between the quote and the confirm is refused, not silently charged: the person agreed to the
    // number they were shown, and a price edited at 11:59 must not be billed at the 12:00 rate.
    if (body.expectedFee !== undefined && body.expectedFee !== feeAmount) {
      throw new ConflictException({
        code: 'WITHDRAWAL_FEE_CHANGED',
        message: `الرسوم اتغيرت من ${body.expectedFee} لـ ${feeAmount} ${currency}. راجع المبلغ وأكد تاني.`,
        expectedFee: body.expectedFee,
        feeAmount,
        currency,
      });
    }

    const created = await this.db.transaction(async (tx) => {
      await tx.select({ id: schema.influencers.id }).from(schema.influencers).where(eq(schema.influencers.id, me.id)).for('update');
      const wallet = (await this.figures(tx as Executor, me.id, minimumWithdrawal)).find((entry) => entry.currency === currency);
      if (!wallet) {
        throw new ConflictException({
          code: 'WITHDRAWAL_NO_BALANCE',
          message: `مفيش رصيد ليكي بالعملة ${currency}، فمفيش حاجة تنسحبي منها.`,
          currency,
        });
      }
      if (body.amount < minimumWithdrawal) {
        throw new ConflictException({
          code: 'WITHDRAWAL_BELOW_MINIMUM',
          message: `أقل مبلغ للسحب هو ${minimumWithdrawal} ${currency}.`,
          minimumWithdrawal,
          currency,
        });
      }
      if (body.amount > wallet.available) {
        throw new ConflictException({
          code: 'WITHDRAWAL_EXCEEDS_AVAILABLE',
          message:
            wallet.reserved > 0 || wallet.held > 0
              ? `المتاح للسحب الآن ${wallet.available} ${currency}${
                  wallet.reserved > 0 ? `، وفيه ${wallet.reserved} ${currency} محجوزة في طلب لسه بيتدرس` : ''
                }${wallet.held > 0 ? `، وفيه ${wallet.held} ${currency} لسه في مدة الانتظار بعد دفع البراند` : ''}.`
              : `المتاح للسحب الآن ${wallet.available} ${currency}.`,
          available: wallet.available,
          reserved: wallet.reserved,
          held: wallet.held,
          currency,
        });
      }
      const [row] = await tx
        .insert(schema.withdrawals)
        .values({
          influencerId: me.id,
          currency,
          amount: body.amount,
          feeAmount,
          method: rail.method,
          iban: rail.iban,
          instapayAddress: rail.instapayAddress,
          walletProvider: rail.walletProvider,
          walletPhone: rail.walletPhone,
        })
        .returning();
      await recordAudit(tx as unknown as Db, {
        scope: 'PLATFORM',
        actorUserId: userId,
        action: 'WITHDRAWAL_REQUESTED',
        subjectKind: 'WITHDRAWAL',
        subjectId: row.id,
        to: { status: 'REQUESTED', amount: row.amount, feeAmount: row.feeAmount, netAmount: row.amount - row.feeAmount, currency: row.currency, method: row.method },
        metadata: { influencerId: me.id, availableBefore: wallet.available, reservedBefore: wallet.reserved },
      });
      return row;
    });
    // Written after the request is committed, best effort: see NotificationsService.emit.
    await this.notifications.emit(this.db, await withdrawalRequestedRows(this.db, created.id));
    // The row still carries the provider it was stored with, and the read no longer returns it: the answer
    // to the request is the same shape as the queue and the detail, so no screen sees a field nobody asked for.
    const answer = { ...created };
    delete (answer as Partial<typeof created>).walletProvider;
    return answer;
  }

  /**
   * Her invoices: one per settlement line that owes her money or has paid her.
   *
   * An ACCRUED line is an agreement whose work is not recorded yet, so there is nothing to invoice yet,
   * and a VOID line owes nothing. Every figure is read off the line and its campaign here rather than
   * stored on an invoice of its own, so the document and the ledger cannot disagree.
   */
  async invoices(userId: string) {
    const limits = await this.settings.get('wallet');
    const me = await this.influencers.requireByUserId(userId);
    const rows = await this.loadInvoiceRows(me.id, limits.historyLimit);
    const tax = await this.taxByCampaign([...new Set(rows.map((row) => row.campaignId))]);
    const frozenBySettlement = await this.loadFrozenStatements(rows);
    const items = rows.map((row) => this.buildInvoiceItem(row, frozenBySettlement.get(row.id), tax.get(row.campaignId)));
    const totals = this.summarizeInvoiceTotals(items);
    return { items, totals };
  }

  private async loadInvoiceRows(influencerId: string, limit: number) {
    return this.db
      .select({
        id: schema.settlements.id,
        amount: schema.settlements.amount,
        currency: schema.settlements.currency,
        status: schema.settlements.status,
        agreedAt: schema.settlements.agreedAt,
        campaignId: schema.settlements.campaignId,
        campaignName: schema.campaigns.name,
        campaignValue: schema.campaigns.budget,
        brandName: schema.brands.name,
        campaignStatus: schema.campaigns.status,
      })
      .from(schema.settlements)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.settlements.campaignId))
      .innerJoin(schema.brands, eq(schema.brands.id, schema.settlements.brandId))
      .innerJoin(schema.invitations, eq(schema.invitations.id, schema.settlements.invitationId))
      .where(
        and(
          eq(schema.settlements.influencerId, influencerId),
          inArray(schema.settlements.status, ['PAYABLE', 'PAID']),
          ne(schema.invitations.executionStatus, 'CANCELED'),
        ),
      )
      .orderBy(desc(schema.settlements.agreedAt))
      .limit(limit);
  }

  private async loadFrozenStatements(rows: { id: string; campaignStatus: string }[]) {
    const closed = rows.filter((row) => CLOSED_CAMPAIGN_STATUSES.includes(row.campaignStatus as never));
    if (closed.length === 0) return new Map<string, typeof schema.settlementStatements.$inferSelect>();
    const frozen = await this.db
      .select()
      .from(schema.settlementStatements)
      .where(inArray(schema.settlementStatements.settlementId, closed.map((row) => row.id)));
    return new Map(frozen.map((row) => [row.settlementId, row]));
  }

  private buildInvoiceItem(
    row: Awaited<ReturnType<WalletService['loadInvoiceRows']>>[number],
    snapshot: typeof schema.settlementStatements.$inferSelect | undefined,
    taxInfo: { countryCode: string | null; taxRateBp: number | null } | undefined,
  ) {
    if (snapshot) {
      return {
        invoiceNumber: snapshot.invoiceNumber,
        settlementId: row.id,
        issuedAt: snapshot.issuedAt,
        status: row.status as 'PAYABLE' | 'PAID',
        currency: snapshot.currency,
        brandName: row.brandName,
        campaignName: row.campaignName,
        campaignValue: row.campaignValue,
        commissionBp: 0,
        commissionAmount: 0,
        amount: snapshot.amount,
        net: snapshot.amount,
        taxCountryCode: snapshot.taxCountryCode,
        taxRateBp: snapshot.taxRateBp,
        taxAmount: snapshot.taxAmount,
        gross: snapshot.gross,
        frozen: true,
      };
    }
    const rate = taxInfo?.taxRateBp ?? null;
    const { taxAmount, gross } = taxOf(row.amount, rate);
    return {
      invoiceNumber: invoiceNumber(row),
      settlementId: row.id,
      issuedAt: row.agreedAt,
      status: row.status as 'PAYABLE' | 'PAID',
      currency: row.currency,
      brandName: row.brandName,
      campaignName: row.campaignName,
      campaignValue: row.campaignValue,
      commissionBp: 0,
      commissionAmount: 0,
      amount: row.amount,
      net: row.amount,
      taxCountryCode: taxInfo?.countryCode ?? null,
      taxRateBp: rate,
      taxAmount,
      gross,
      frozen: false,
    };
  }

  private summarizeInvoiceTotals(items: { currency: string; amount: number; taxAmount: number | null }[]) {
    return [...new Set(items.map((item) => item.currency))].map((currency) => {
      const lines = items.filter((item) => item.currency === currency);
      const amount = lines.reduce((sum, line) => sum + line.amount, 0);
      const taxKnown = lines.every((line) => line.taxAmount !== null);
      const taxAmount = taxKnown ? lines.reduce((sum, line) => sum + (line.taxAmount ?? 0), 0) : null;
      const gross = taxAmount === null ? null : amount + taxAmount;
      return { currency, amount, taxAmount, gross };
    });
  }

  /**
   * The tax rate that applies to each campaign's line, through the country its branches sit in.
   *
   * A campaign with no branch, or with branches in more than one country, has no single rate, and a
   * country with no rate set has none either: all three are null, never zero and never a guess.
   */
  private async taxByCampaign(campaignIds: string[]) {
    const out = new Map<string, { countryCode: string | null; taxRateBp: number | null }>();
    if (campaignIds.length === 0) return out;
    const rows = await this.db
      .select({ campaignId: schema.campaignBranches.campaignId, countryCode: schema.branches.countryCode })
      .from(schema.campaignBranches)
      .innerJoin(schema.branches, eq(schema.branches.id, schema.campaignBranches.branchId))
      .where(inArray(schema.campaignBranches.campaignId, campaignIds));
    const countries = new Map<string, Set<string>>();
    for (const row of rows) {
      const found = countries.get(row.campaignId) ?? new Set<string>();
      found.add(row.countryCode);
      countries.set(row.campaignId, found);
    }
    const codes = [...new Set(rows.map((row) => row.countryCode))];
    const rates = codes.length
      ? await this.db
          .select({ code: schema.countries.code, taxRateBp: schema.countries.taxRateBp })
          .from(schema.countries)
          .where(inArray(schema.countries.code, codes))
      : [];
    const rateOf = new Map(rates.map((row) => [row.code, row.taxRateBp]));
    for (const campaignId of campaignIds) {
      const set = countries.get(campaignId);
      const countryCode = set && set.size === 1 ? [...set][0] : null;
      out.set(campaignId, { countryCode, taxRateBp: countryCode ? (rateOf.get(countryCode) ?? null) : null });
    }
    return out;
  }

  /**
   * Her whole ledger as one list: deposits and requests together, newest first.
   *
   * A deposit is a settlement line that has become PAYABLE or PAID. A line that has not reached PAYABLE
   * is not in this list at all: ACCRUED is an agreement whose work is not recorded, and drawing it as
   * money arriving is the exact misunderstanding this screen exists to prevent.
   *
   * The amounts are signed, a deposit positive and a request negative, and nothing here is summed. A
   * campaign is paid in its own currency and nothing converts, so a total across two currencies would be
   * a number with an invented exchange rate behind it.
   */
  async transactions(userId: string) {
    const limits = await this.settings.get('wallet');
    const me = await this.influencers.requireByUserId(userId);
    const deposits = await this.db
      .select({
        id: schema.settlements.id,
        amount: schema.settlements.amount,
        currency: schema.settlements.currency,
        status: schema.settlements.status,
        agreedAt: schema.settlements.agreedAt,
        payableAt: schema.settlements.payableAt,
        campaignId: schema.settlements.campaignId,
        campaignName: schema.campaigns.name,
      })
      .from(schema.settlements)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.settlements.campaignId))
      .where(and(eq(schema.settlements.influencerId, me.id), inArray(schema.settlements.status, ['PAYABLE', 'PAID'])))
      .orderBy(desc(schema.settlements.agreedAt))
      .limit(limits.historyLimit);
    const requests = await this.db
      .select({
        id: schema.withdrawals.id,
        amount: schema.withdrawals.amount,
        currency: schema.withdrawals.currency,
        status: schema.withdrawals.status,
        requestedAt: schema.withdrawals.requestedAt,
      })
      .from(schema.withdrawals)
      .where(eq(schema.withdrawals.influencerId, me.id))
      .orderBy(desc(schema.withdrawals.requestedAt))
      .limit(limits.historyLimit);

    // The same instants the wallet's `held` figure is built from, so a row can say when its own money
    // leaves the hold and the log cannot disagree with the balance above it.
    const releases = await this.releaseInstants(
      this.db,
      [...new Set(deposits.map((row) => row.campaignId))],
    );

    const rows = [
      ...deposits.map((row) => ({
        kind: 'DEPOSIT' as const,
        // The moment it became hers to withdraw. A row only reaches PAYABLE with this set; the agreement
        // date is the fallback rather than null, so the list still has a date to order by.
        at: row.payableAt ?? row.agreedAt,
        amount: row.amount,
        currency: row.currency,
        campaignName: row.campaignName,
        campaignId: row.campaignId,
        releaseAt: releases.get(row.campaignId) ?? null,
        status: row.status as 'PAYABLE' | 'PAID',
        invoiceNumber: invoiceNumber(row),
        settlementId: row.id,
        withdrawalId: null,
      })),
      ...requests.map((row) => ({
        kind: 'WITHDRAWAL' as const,
        at: row.requestedAt,
        amount: -row.amount,
        currency: row.currency,
        campaignName: null,
        campaignId: null,
        releaseAt: null,
        status: row.status,
        invoiceNumber: null,
        settlementId: null,
        withdrawalId: row.id,
      })),
    ].sort((a, b) => b.at.getTime() - a.at.getTime());
    return { items: rows.slice(0, limits.historyLimit) };
  }

  /**
   * The destinations she has already used, newest first, one per rail and destination.
   *
   * Derived from her own requests rather than a table of saved ones: the request is already the record of
   * where the money was sent, so there is nothing to keep in sync and nothing to go stale.
   *
   * Only a request the platform approved, or one still waiting, is offered back. A rejected request was
   * usually refused because its destination was wrong, and a failed transfer is a destination that did
   * not work: offering either again would invite the same mistake.
   */
  async destinations(userId: string) {
    const limits = await this.settings.get('wallet');
    const me = await this.influencers.requireByUserId(userId);
    const rows = await this.db
      .select({
        method: schema.withdrawals.method,
        iban: schema.withdrawals.iban,
        instapayAddress: schema.withdrawals.instapayAddress,
        walletPhone: schema.withdrawals.walletPhone,
        requestedAt: schema.withdrawals.requestedAt,
      })
      .from(schema.withdrawals)
      .where(and(eq(schema.withdrawals.influencerId, me.id), inArray(schema.withdrawals.status, ['APPROVED', 'REQUESTED'])))
      .orderBy(desc(schema.withdrawals.requestedAt));
    const seen = new Set<string>();
    const items: z.infer<typeof savedDestinationSchema>[] = [];
    for (const row of rows) {
      const key = destinationKey(row);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({
        method: row.method,
        iban: row.iban,
        instapayAddress: row.instapayAddress,
        walletPhone: row.walletPhone,
        display: maskedDestination(row),
        lastUsedAt: row.requestedAt,
      });
      if (items.length === limits.savedDestinations) break;
    }
    return { items };
  }

  /** Her saved payout methods, default first: what the withdraw form fills itself from. */
  async payoutMethods(userId: string) {
    const me = await this.influencers.requireByUserId(userId);
    const rows = await this.db
      .select()
      .from(schema.influencerPayoutMethods)
      .where(eq(schema.influencerPayoutMethods.influencerId, me.id))
      .orderBy(desc(schema.influencerPayoutMethods.isDefault), asc(schema.influencerPayoutMethods.createdAt));
    return {
      items: rows.map((row) => ({
        id: row.id,
        method: row.method,
        label: row.label,
        display: maskedDestination(row),
        isDefault: row.isDefault,
        createdAt: row.createdAt.toISOString(),
      })),
    };
  }

  /**
   * Saving a method. The first one she saves becomes the default by itself, because a saved method nobody
   * uses is a row she has to think about; marking another default unsets the old one in the same statement
   * pair, since the partial unique index allows only one.
   */
  async addPayoutMethod(userId: string, body: z.infer<typeof addPayoutMethodSchema>) {
    const me = await this.influencers.requireByUserId(userId);
    const created = await this.db.transaction(async (tx) => {
      const existing = await tx
        .select({ id: schema.influencerPayoutMethods.id, isDefault: schema.influencerPayoutMethods.isDefault })
        .from(schema.influencerPayoutMethods)
        .where(eq(schema.influencerPayoutMethods.influencerId, me.id));
      const makeDefault = body.isDefault === true || existing.length === 0;
      if (makeDefault) {
        await tx
          .update(schema.influencerPayoutMethods)
          .set({ isDefault: false })
          .where(and(eq(schema.influencerPayoutMethods.influencerId, me.id), eq(schema.influencerPayoutMethods.isDefault, true)));
      }
      const [row] = await tx
        .insert(schema.influencerPayoutMethods)
        .values({
          influencerId: me.id,
          method: body.method,
          label: body.label ?? null,
          iban: body.method === 'BANK_TRANSFER' ? (body.iban ?? null) : null,
          instapayAddress: body.method === 'INSTAPAY' ? (body.instapayAddress ?? null) : null,
          walletProvider: body.method === 'WALLET' ? (body.walletProvider ?? null) : null,
          walletPhone: body.method === 'WALLET' ? (body.walletPhone ?? null) : null,
          isDefault: makeDefault,
        })
        .returning();
      return row;
    });
    return {
      id: created.id,
      method: created.method,
      label: created.label,
      display: maskedDestination(created),
      isDefault: created.isDefault,
      createdAt: created.createdAt.toISOString(),
    };
  }

  /** Removing one. Removing the default leaves none, and the form goes back to asking - it does not promote. */
  async removePayoutMethod(userId: string, id: string) {
    const me = await this.influencers.requireByUserId(userId);
    const [gone] = await this.db
      .delete(schema.influencerPayoutMethods)
      .where(and(eq(schema.influencerPayoutMethods.influencerId, me.id), eq(schema.influencerPayoutMethods.id, id)))
      .returning({ id: schema.influencerPayoutMethods.id });
    if (!gone) {
      throw new NotFoundException({
        code: 'PAYOUT_METHOD_NOT_FOUND',
        message: 'الطريقة دي مش موجودة عندك.',
      });
    }
    return { id: gone.id, removed: true };
  }

  /** Making one the default, in one transaction so the old default is off before the new one is on. */
  async setDefaultPayoutMethod(userId: string, id: string) {
    const me = await this.influencers.requireByUserId(userId);
    const row = await this.db.transaction(async (tx) => {
      const [target] = await tx
        .select()
        .from(schema.influencerPayoutMethods)
        .where(and(eq(schema.influencerPayoutMethods.influencerId, me.id), eq(schema.influencerPayoutMethods.id, id)));
      if (!target) {
        throw new NotFoundException({ code: 'PAYOUT_METHOD_NOT_FOUND', message: 'الطريقة دي مش موجودة عندك.' });
      }
      await tx
        .update(schema.influencerPayoutMethods)
        .set({ isDefault: false })
        .where(and(eq(schema.influencerPayoutMethods.influencerId, me.id), eq(schema.influencerPayoutMethods.isDefault, true)));
      const [updated] = await tx
        .update(schema.influencerPayoutMethods)
        .set({ isDefault: true, updatedAt: new Date() })
        .where(eq(schema.influencerPayoutMethods.id, id))
        .returning();
      return updated;
    });
    return {
      id: row.id,
      method: row.method,
      label: row.label,
      display: maskedDestination(row),
      isDefault: row.isDefault,
      createdAt: row.createdAt.toISOString(),
    };
  }

  /** One saved method, read only through the owner, so an id from elsewhere finds nothing. */
  private async requirePayoutMethod(influencerId: string, id: string) {
    const [row] = await this.db
      .select()
      .from(schema.influencerPayoutMethods)
      .where(and(eq(schema.influencerPayoutMethods.influencerId, influencerId), eq(schema.influencerPayoutMethods.id, id)));
    if (!row) {
      throw new NotFoundException({ code: 'PAYOUT_METHOD_NOT_FOUND', message: 'الطريقة دي مش موجودة عندك.' });
    }
    return row;
  }

  /** The console's queue: every request in one state, with the destination in front of the decider. */
  async queue(status?: (typeof schema.withdrawalStatus.enumValues)[number]) {
    const limits = await this.settings.get('wallet');
    const where = status ? eq(schema.withdrawals.status, status) : undefined;
    const rows = await this.db
      .select({
        id: schema.withdrawals.id,
        currency: schema.withdrawals.currency,
        amount: schema.withdrawals.amount,
        method: schema.withdrawals.method,
        iban: schema.withdrawals.iban,
        instapayAddress: schema.withdrawals.instapayAddress,
        walletPhone: schema.withdrawals.walletPhone,
        status: schema.withdrawals.status,
        requestedAt: schema.withdrawals.requestedAt,
        decidedAt: schema.withdrawals.decidedAt,
        transferReference: schema.withdrawals.transferReference,
        decisionReason: schema.withdrawals.decisionReason,
        influencerId: schema.withdrawals.influencerId,
        influencerName: schema.influencers.displayName,
        decidedByUserId: schema.withdrawals.decidedByUserId,
      })
      .from(schema.withdrawals)
      .innerJoin(schema.influencers, eq(schema.influencers.id, schema.withdrawals.influencerId))
      .where(where)
      .orderBy(asc(schema.withdrawals.requestedAt))
      .limit(limits.queueLimit);
    // The list stops at the cap so the screen stays a screen; the count does not, so the number beside
    // it is how many requests are in that state rather than how many rows were drawn.
    const [{ count }] = await this.db.select({ count: sql<number>`count(*)::int` }).from(schema.withdrawals).where(where);
    // Who decided, named in one query rather than one per row. Null on a row still waiting, which is a
    // different thing from a name nobody could find.
    const deciderIds = [...new Set(rows.map((row) => row.decidedByUserId).filter((id): id is string => Boolean(id)))];
    const deciders = deciderIds.length
      ? await this.db.select({ id: schema.users.id, fullName: schema.users.fullName }).from(schema.users).where(inArray(schema.users.id, deciderIds))
      : [];
    const nameOf = new Map(deciders.map((user) => [user.id, user.fullName]));
    return {
      items: rows.map((row) => ({
        ...row,
        decidedByName: row.decidedByUserId ? (nameOf.get(row.decidedByUserId) ?? null) : null,
      })),
      total: count,
      limit: limits.queueLimit,
    };
  }

  /**
   * Her wallet beside the request, for the admin who is about to decide it.
   *
   * The figures are the ones her own route reads, from the same ledger: every currency she has rows in,
   * never summed. `reserved` counts the request being viewed while it is still open, so the amount on
   * the request and the hold behind it are the same money and the screen can say so.
   *
   * A wallet that cannot be computed is absent rather than zeroed: a request read that answers with
   * `available: 0` would tell the admin the platform owes her nothing, which is a different and much
   * worse statement than "the balance could not be read".
   */
  private async walletFor(influencerId: string) {
    try {
      const { minimumWithdrawal } = await this.settings.get('wallet');
      const currencies = await this.figures(this.db, influencerId, minimumWithdrawal);
      return {
        currencies: currencies.map((entry) => ({
          currency: entry.currency,
          available: entry.available,
          reserved: entry.reserved,
          held: entry.held,
          payable: entry.payable,
          awaitingBrandPayment: entry.awaitingBrandPayment,
          paid: entry.paid,
        })),
      };
    } catch (error) {
      this.logger.warn(`wallet could not be read for ${influencerId}: ${(error as Error).message}`);
      return undefined;
    }
  }

  /** One request, with the person, the decision on it, and her wallet behind it. */
  async detail(id: string) {
    const [row] = await this.db
      .select({
        id: schema.withdrawals.id,
        currency: schema.withdrawals.currency,
        amount: schema.withdrawals.amount,
        method: schema.withdrawals.method,
        iban: schema.withdrawals.iban,
        instapayAddress: schema.withdrawals.instapayAddress,
        walletPhone: schema.withdrawals.walletPhone,
        status: schema.withdrawals.status,
        requestedAt: schema.withdrawals.requestedAt,
        decidedAt: schema.withdrawals.decidedAt,
        transferReference: schema.withdrawals.transferReference,
        decisionReason: schema.withdrawals.decisionReason,
        influencerId: schema.withdrawals.influencerId,
        influencerName: schema.influencers.displayName,
        decidedByUserId: schema.withdrawals.decidedByUserId,
      })
      .from(schema.withdrawals)
      .innerJoin(schema.influencers, eq(schema.influencers.id, schema.withdrawals.influencerId))
      .where(eq(schema.withdrawals.id, id));
    if (!row) throw new NotFoundException('Withdrawal not found');
    const [decider] = row.decidedByUserId
      ? await this.db.select({ fullName: schema.users.fullName }).from(schema.users).where(eq(schema.users.id, row.decidedByUserId))
      : [];
    return { ...row, decidedByName: decider?.fullName ?? null, wallet: await this.walletFor(row.influencerId) };
  }

  /**
   * Approves a request: the transfer was made, and this is where the ledger learns it.
   *
   * The rows are taken oldest agreement first, and a row is paid only up to what it still owes, so a
   * request that does not land on a row boundary pays the last row in part. If the ledger no longer
   * covers the request (a row was voided after she asked), nothing is paid and the admin is told, rather
   * than sending less than she asked for under an approval that says otherwise.
   */
  async approve(id: string, adminUserId: string, body: z.infer<typeof approveWithdrawalSchema>) {
    let decided;
    try {
      decided = await this.db.transaction(async (tx) => {
        const withdrawal = await this.loadRequestedWithdrawal(tx, id);
        await tx.select({ id: schema.influencers.id }).from(schema.influencers).where(eq(schema.influencers.id, withdrawal.influencerId)).for('update');
        const allocations = await this.allocatePayableSettlements(tx, withdrawal);
        await this.settleWithdrawalAllocations(tx, { withdrawalId: id, adminUserId, transferReference: body.transferReference, allocations });
        return this.finalizeWithdrawalApproval(tx, { withdrawalId: id, adminUserId, transferReference: body.transferReference, allocations });
      });
    } catch (error) {
      // A refusal thrown inside the transaction takes its own audit row down with it: the rollback undoes the
      // write that would have said why. A refusal that moves no money and leaves no trace is indistinguishable
      // from a request that never arrived - so it is recorded on the caller's connection, outside the
      // transaction that refused, and then rethrown unchanged.
      if (error instanceof ConflictException) {
        const response = error.getResponse() as { code?: string; message?: string };
        if (response?.code === 'WITHDRAWAL_NOT_COVERED') {
          await recordAudit(this.db, {
            scope: 'PLATFORM',
            actorUserId: adminUserId,
            action: 'WITHDRAWAL_APPROVAL_REFUSED',
            subjectKind: 'WITHDRAWAL',
            subjectId: id,
            metadata: { code: response.code, message: response.message },
          });
        }
      }
      throw error;
    }
    await this.notifications.emit(this.db, await withdrawalDecidedRows(this.db, id, 'APPROVED', null));
    return decided;
  }

  private async loadRequestedWithdrawal(tx: Parameters<Parameters<Db['transaction']>[0]>[0], id: string) {
    const [withdrawal] = await tx.select().from(schema.withdrawals).where(eq(schema.withdrawals.id, id));
    if (!withdrawal) throw new NotFoundException('Withdrawal not found');
    if (withdrawal.status !== 'REQUESTED') {
      throw new ConflictException({
        code: 'WITHDRAWAL_ALREADY_DECIDED',
        message: `This request is ${withdrawal.status}; only a REQUESTED one can be decided`,
        status: withdrawal.status,
      });
    }
    return withdrawal;
  }

  private async allocatePayableSettlements(
    tx: Parameters<Parameters<Db['transaction']>[0]>[0],
    withdrawal: typeof schema.withdrawals.$inferSelect,
  ) {
    const payable = await tx
      .select({
        id: schema.settlements.id,
        amount: schema.settlements.amount,
        paidAmount: schema.settlements.paidAmount,
        campaignId: schema.settlements.campaignId,
      })
      .from(schema.settlements)
      .where(
        and(
          eq(schema.settlements.influencerId, withdrawal.influencerId),
          eq(schema.settlements.currency, withdrawal.currency),
          eq(schema.settlements.status, 'PAYABLE'),
        ),
      )
      .orderBy(asc(schema.settlements.agreedAt), asc(schema.settlements.id));
    const paid = await this.paidCampaigns(tx as Executor, [...new Set(payable.map((row) => row.campaignId))]);
    const candidates = payable.filter((row) => paid.has(row.campaignId));

    let remaining = withdrawal.amount;
    const allocations: { settlementId: string; amount: number }[] = [];
    for (const row of candidates) {
      if (remaining <= 0) break;
      const take = Math.min(remaining, row.amount - row.paidAmount);
      if (take <= 0) continue;
      allocations.push({ settlementId: row.id, amount: take });
      remaining -= take;
    }
    if (remaining > 0) {
      throw new ConflictException({
        code: 'WITHDRAWAL_NOT_COVERED',
        message: `The ledger no longer covers this request: ${remaining} ${withdrawal.currency} short. Reject it and ask her to request again`,
        missing: remaining,
        currency: withdrawal.currency,
      });
    }
    return allocations;
  }

  private async settleWithdrawalAllocations(
    tx: Parameters<Parameters<Db['transaction']>[0]>[0],
    input: { withdrawalId: string; adminUserId: string; transferReference: string; allocations: { settlementId: string; amount: number }[] },
  ) {
    for (const allocation of input.allocations) {
      const paid = await this.ledger.pay(tx as unknown as Db, allocation.settlementId, {
        amount: allocation.amount,
        paidByUserId: input.adminUserId,
        paymentReference: input.transferReference,
      });
      if (!paid) {
        throw new ConflictException({
          code: 'WITHDRAWAL_NOT_COVERED',
          message: 'A settlement row behind this request moved while it was being paid; nothing was sent',
          settlementId: allocation.settlementId,
        });
      }
      await recordAudit(tx as unknown as Db, {
        scope: 'PLATFORM',
        actorUserId: input.adminUserId,
        action: 'SETTLEMENT_PAID',
        subjectKind: 'SETTLEMENT',
        subjectId: allocation.settlementId,
        from: { status: 'PAYABLE', paidAmount: paid.paidAmount - allocation.amount },
        to: { status: paid.status, paidAmount: paid.paidAmount, amount: paid.amount, currency: paid.currency },
        metadata: { withdrawalId: input.withdrawalId, amount: allocation.amount, paymentReference: input.transferReference },
      });
    }
  }

  private async finalizeWithdrawalApproval(
    tx: Parameters<Parameters<Db['transaction']>[0]>[0],
    input: { withdrawalId: string; adminUserId: string; transferReference: string; allocations: { settlementId: string; amount: number }[] },
  ) {
    const [updated] = await tx
      .update(schema.withdrawals)
      .set({
        status: 'APPROVED',
        decidedAt: new Date(),
        decidedByUserId: input.adminUserId,
        transferReference: input.transferReference,
        updatedAt: new Date(),
      })
      .where(and(eq(schema.withdrawals.id, input.withdrawalId), eq(schema.withdrawals.status, 'REQUESTED')))
      .returning();
    if (!updated) {
      throw new ConflictException({ code: 'WITHDRAWAL_ALREADY_DECIDED', message: 'This request was decided by someone else' });
    }
    await recordAudit(tx as unknown as Db, {
      scope: 'PLATFORM',
      actorUserId: input.adminUserId,
      action: 'WITHDRAWAL_APPROVED',
      subjectKind: 'WITHDRAWAL',
      subjectId: input.withdrawalId,
      from: { status: 'REQUESTED' },
      to: {
        status: 'APPROVED',
        amount: updated.amount,
        currency: updated.currency,
        transferReference: input.transferReference,
        allocations: input.allocations,
      },
      metadata: { influencerId: updated.influencerId, method: updated.method },
    });
    return updated;
  }

  /**
   * Refuses a request, or records a transfer that did not go through. Neither touches the ledger: the
   * money was only ever held by the request, so ending the request is the whole release.
   */
  async decide(id: string, adminUserId: string, decision: 'REJECTED' | 'FAILED', body: z.infer<typeof rejectWithdrawalSchema>) {
    const decided = await this.db.transaction(async (tx) => {
      const [before] = await tx.select().from(schema.withdrawals).where(eq(schema.withdrawals.id, id));
      if (!before) throw new NotFoundException('Withdrawal not found');
      if (before.status !== 'REQUESTED') {
        throw new ConflictException({
          code: 'WITHDRAWAL_ALREADY_DECIDED',
          message: `This request is ${before.status}; only a REQUESTED one can be decided`,
          status: before.status,
        });
      }
      const [updated] = await tx
        .update(schema.withdrawals)
        .set({
          status: decision,
          decidedAt: new Date(),
          decidedByUserId: adminUserId,
          decisionReason: body.reason,
          updatedAt: new Date(),
        })
        .where(and(eq(schema.withdrawals.id, id), eq(schema.withdrawals.status, 'REQUESTED')))
        .returning();
      if (!updated) {
        throw new ConflictException({ code: 'WITHDRAWAL_ALREADY_DECIDED', message: 'This request was decided by someone else' });
      }
      await recordAudit(tx as unknown as Db, {
        scope: 'PLATFORM',
        actorUserId: adminUserId,
        action: decision === 'REJECTED' ? 'WITHDRAWAL_REJECTED' : 'WITHDRAWAL_FAILED',
        subjectKind: 'WITHDRAWAL',
        subjectId: id,
        from: { status: 'REQUESTED' },
        to: { status: decision, amount: updated.amount, currency: updated.currency, reason: body.reason },
        metadata: { influencerId: updated.influencerId, method: updated.method },
      });
      return updated;
    });
    await this.notifications.emit(this.db, await withdrawalDecidedRows(this.db, id, decision, body.reason));
    return decided;
  }
}
