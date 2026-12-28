import { releaseQueuedInvitees } from './campaigns.service.js';
import type { ResolvedRates } from './rates.js';
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { BrandContext } from '../../common/auth.types.js';
import { DB, schema, type Db } from '../../db/db.js';
import { SettingsService } from '../platform/settings.service.js';
import { StorageService } from '../storage/storage.service.js';
import { BrandClosureService } from '../wallet/brand-closure.service.js';
import { BrandLedgerService } from '../wallet/brand-ledger.service.js';
import { NotificationsService, type NotificationRow, type StagedPush } from '../notifications/notifications.service.js';
import { paymentReviewedRows, paymentSubmittedRows } from '../notifications/emitters.js';
import { assertCampaignTransition, type CampaignStatusValue } from './state.js';
import { recordAudit } from '../platform/audit.service.js';
import { campaignScopeOf, campaignScopeSql } from '../brands/campaign-scope.js';
import { CampaignPricingService, computeCost, computeGiftCost } from './campaign-pricing.service.js';
import { CampaignTopupsService, type TopupFunding } from './campaign-topups.service.js';
import { offersCash } from './compensation.js';
import { startOfDayOn } from '../../common/local-day.js';

/**
 * The states whose money is committed and not yet paid: «حملات جارية» on the billing screen's tile.
 *
 * AWAITING_PAYMENT is in it. From the brand's side the money is committed the moment the settlements are
 * agreed - a tile that hid it until a receipt was approved would show them less tied up than they are.
 * PAID_AWAITING_VERIFICATION is in it too: a receipt that has not been approved is not a payment.
 */
const RESERVED_STATES = ['AWAITING_PAYMENT', 'PAID_AWAITING_VERIFICATION', 'ACTIVE', 'PAUSED'] as const;

/** The calendar quarter as a window, on the operating day of the brand's own country. */
function quarterWindow(countryCode: string | null | undefined, now: Date = new Date()) {
  const year = now.getUTCFullYear();
  const quarter = Math.floor(now.getUTCMonth() / 3);
  const startMonth = quarter * 3;
  const iso = (month: number) => `${month < 12 ? year : year + 1}-${String((month % 12) + 1).padStart(2, '0')}-01`;
  const fromDay = iso(startMonth);
  const toDay = iso(startMonth + 3);
  const from = startOfDayOn(countryCode, fromDay);
  const to = startOfDayOn(countryCode, toDay);
  // The quarter as calendar days in the brand's own operating day, beside the instants. An instant is only
  // unambiguous to a reader who knows the zone: Cairo's first of October is 30 September in UTC, so a screen that
  // reads the month out of `from` labels the quarter before it. The days say it without the arithmetic.
  return { from, to, fromDay, toDay, label: `${year}-Q${quarter + 1}` };
}

const rows = <T>(result: unknown): T[] => (((result as { rows?: T[] }).rows ?? result) as T[]);

export { computeCost, computeGiftCost };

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
 * Whether the bill is still open: a bill above zero, no receipt already standing, and a campaign that has
 * been submitted.
 *
 * Beyond the draft exclusion above, status is deliberately not part of it. A campaign that has finished,
 * or been canceled, can still owe money - a partial bill on a canceled campaign is money the brand still
 * has to settle - so a rule that gated on status left the panel silent on the one campaign that most
 * needs paying. The bill itself is the fact; the state is not.
 *
 * A bill of zero is not a bill: nothing is owed, so there is nothing to submit, and the screen stays
 * quiet without pretending money is outstanding.
 */
export function billIsOpen(input: { totalDue: number | null; standingReceipt: boolean; status: string }): boolean {
  return (
    input.totalDue !== null &&
    input.totalDue > 0 &&
    !input.standingReceipt &&
    !(UNPAYABLE_STATES as readonly string[]).includes(input.status)
  );
}

/**
 * What makes an open bill payable by a transfer receipt: somewhere to send it.
 *
 * One destination is enough, and it is the method's own. This rule used to demand the bank account for
 * every method, so a brand that had an InstaPay address and a wallet number but no IBAN could not pay at
 * all - one destination treated as the only destination, which is the same defect as a settings save that
 * writes one field over the others. The bank account is one of the three, not the gate on all of them.
 */
export function billIsPayable(input: {
  totalDue: number | null;
  hasReceiptDestination: boolean;
  standingReceipt: boolean;
  status: string;
}): boolean {
  return billIsOpen(input) && input.hasReceiptDestination;
}

/** The destination a method needs, read from the one billing settings row the console writes. */
export type ReceiptBilling = {
  bank: { bankName: string; accountName: string; iban: string };
  instapay: string;
  wallets: { provider: string; number: string }[];
};

/** Whether the platform can receive a receipt by this method: the fact that method needs is configured. */
export function receiptDestinationConfigured(billing: ReceiptBilling, method: 'TRANSFER' | 'INSTAPAY' | 'DIGITAL_WALLET'): boolean {
  if (method === 'TRANSFER') return Boolean(billing.bank.bankName && billing.bank.accountName && billing.bank.iban);
  if (method === 'INSTAPAY') return billing.instapay.trim().length > 0;
  return billing.wallets.length > 0;
}

/**
 * What a campaign costs: the agreed price of its influencers, the platform's fee on that cost, and VAT.
 *
 * The fee is a percentage of the influencer cost and never of the brief's budget - the budget is what a
 * brand planned before anyone answered, and charging a percentage of a plan would bill for money nobody
 * agreed to. VAT is a separate figure and null when it has not been settled: a zero would read as a rate
 * of nothing, which is a different claim from "not applied yet".
 */
export function computePayment(budget: number, feeRateBp: number | null): PaymentAmounts {
  if (feeRateBp === null) return { budget, currency: '', feeRateBp: null, feeAmount: null, totalDue: null };
  const feeAmount = Math.round((budget * feeRateBp) / 10_000);
  return { budget, currency: '', feeRateBp, feeAmount, totalDue: budget + feeAmount };
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly settings: SettingsService,
    private readonly storage: StorageService,
    private readonly notifications: NotificationsService,
    private readonly brandLedger: BrandLedgerService,
    private readonly closure: BrandClosureService,
    private readonly pricing: CampaignPricingService,
    private readonly topups: CampaignTopupsService,
  ) {}

  private async emitNotificationBestEffort(label: string, id: string, buildRows: () => Promise<NotificationRow[]>) {
    try {
      await this.notifications.emit(this.db, await buildRows());
    } catch (err) {
      this.logger.error(`${label} ${id} :: ${(err as Error).message}`);
    }
  }

  campaignRates(campaignId: string): Promise<ResolvedRates> {
    return this.pricing.campaignRates(campaignId);
  }

  responsesClosed(campaignId: string): Promise<{ closed: boolean; openUntil: Date | null; unanswered: number }> {
    return this.pricing.responsesClosed(campaignId);
  }

  private async campaign(campaignId: string, brand: BrandContext) {
    const [row] = await this.db
      .select()
      .from(schema.campaigns)
      .where(and(eq(schema.campaigns.id, campaignId), eq(schema.campaigns.brandId, brand.brandId)));
    if (!row) throw new NotFoundException('Campaign not found');
    return row;
  }

  influencerCost(campaignId: string) {
    return this.pricing.influencerCost(campaignId);
  }

  costLines(campaignId: string) {
    return this.pricing.costLines(campaignId);
  }

  costRead(campaignId: string) {
    return this.pricing.costRead(campaignId);
  }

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

  private priceCampaign(
    campaign: { id: string; budget: number | null; currency: string; compensation: string },
    costOverride?: { influencerCost: number; completedInvitations: number },
  ) {
    return this.pricing.priceCampaign(campaign, costOverride);
  }

  async summary(campaignId: string, brand: BrandContext) {
    const campaign = await this.campaign(campaignId, brand);
    const [latest] = await this.db
      .select()
      .from(schema.campaignPayments)
      .where(and(eq(schema.campaignPayments.campaignId, campaignId), eq(schema.campaignPayments.kind, 'CAMPAIGN')))
      .orderBy(desc(schema.campaignPayments.submittedAt))
      .limit(1);
    return this.shapeSummary(campaign, latest, await this.settings.get('billing'));
  }

  /**
   * A page's worth of summaries, in one request.
   *
   * The billing screen needs a summary for every campaign that carries money before it can draw a tab: the
   * receipt decides which tab a campaign belongs to, so the counts cannot be drawn from status alone. One
   * request per campaign made that one round trip per campaign from the portal's own server, on every render.
   *
   * This is the same derivation, not a second one: the single-campaign read and this both go through
   * `shapeSummary`, so a figure cannot differ between the page's table and a campaign's statement page. What
   * it saves is the round trips - the pricing work inside is still per campaign, because it reads that
   * campaign's agreements.
   *
   * Ids that are not this brand's are not an error: they come back in `missing`, so the caller can tell "not
   * yours or not there" from "no money on it", which is a different sentence on a billing page.
   */
  async summaries(campaignIds: string[], brand: BrandContext) {
    const ids = [...new Set(campaignIds)];
    const campaigns = await this.db
      .select()
      .from(schema.campaigns)
      .where(and(eq(schema.campaigns.brandId, brand.brandId), inArray(schema.campaigns.id, ids)));
    const byId = new Map(campaigns.map((row) => [row.id, row]));
    const receipts = await this.db
      .select()
      .from(schema.campaignPayments)
      .where(and(inArray(schema.campaignPayments.campaignId, [...byId.keys()]), eq(schema.campaignPayments.kind, 'CAMPAIGN')))
      .orderBy(desc(schema.campaignPayments.submittedAt));
    // The newest receipt per campaign, which is the one the single read takes with its own limit(1).
    const latest = new Map<string, (typeof receipts)[number]>();
    for (const row of receipts) if (!latest.has(row.campaignId)) latest.set(row.campaignId, row);
    const billing = await this.settings.get('billing');
    const items = [];
    for (const id of ids) {
      const campaign = byId.get(id);
      if (!campaign) continue;
      items.push(await this.shapeSummary(campaign, latest.get(id), billing));
    }
    return { items, missing: ids.filter((id) => !byId.has(id)) };
  }

  /** The one derivation of a campaign's money, shared by the single read and the page's batch. */
  private async shapeSummary(
    campaign: Awaited<ReturnType<PaymentsService['campaign']>>,
    latest: typeof schema.campaignPayments.$inferSelect | undefined,
    // Only the destination blocks are read here; the type says so rather than dragging the whole settings shape in.
    billing: ReceiptBilling,
  ) {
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
          influencerCost: (await this.influencerCost(campaign.id)).influencerCost,
          feeRateBp: latest.feeRateBp,
          feeRateSource: 'stored' as const,
          feeAmount: latest.serviceFee,
          vatRateBp: latest.vatRateBp,
          vatAmount: latest.vatAmount,
          totalDue: latest.amount,
        };
    const bankConfigured = receiptDestinationConfigured(billing, 'TRANSFER');
    // One destination of the three is enough to pay by receipt, and each method is judged by its own: the
    // list below is what the screen draws, and this flag is whether the receipt form can be offered at all.
    const hasReceiptDestination =
      bankConfigured || receiptDestinationConfigured(billing, 'INSTAPAY') || receiptDestinationConfigured(billing, 'DIGITAL_WALLET');
    // The balance is the fourth way to pay and it needs no destination at all: it is money already on the
    // platform. It answers to the bill alone, so a brand with a funded wallet can spend it whatever the
    // console has filled in for the other three.
    const open = billIsOpen({ totalDue: priced.totalDue, standingReceipt: !reopen, status: campaign.status });
    return {
      campaignId: campaign.id,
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
        hasReceiptDestination,
        standingReceipt: !reopen,
        status: campaign.status,
      }),
      // The balance has its own answer, so a screen never has to read `payable` as "anything can be paid":
      // paying from the wallet is open whenever the bill is, and its own shortfall is refused at the press.
      payableByBalance: open,
      bank: bankConfigured ? billing.bank : null,
      // The other two destinations, beside the bank one, because the panel offers four methods and can only draw a
      // block for the ones that have somewhere to send to. Null and an empty list mean "not available yet", and
      // `methodsAvailable` says it once so a screen does not have to infer it from three fields.
      instapay: billing.instapay.trim() ? billing.instapay.trim() : null,
      wallets: billing.wallets,
      methodsAvailable: [
        ...(bankConfigured ? (['BANK_TRANSFER'] as const) : []),
        ...(billing.instapay.trim() ? (['INSTAPAY'] as const) : []),
        ...(billing.wallets.length > 0 ? (['DIGITAL_WALLET'] as const) : []),
        // The brand's own balance needs no destination: it is money already on the platform.
        'WALLET_BALANCE' as const,
      ],
      payment: latest
        ? {
            id: latest.id,
            amount: latest.amount,
            currency: latest.currency,
            feeRateBp: latest.feeRateBp,
            // The breakdown the row has stored, not only the total: a brand reading a past receipt is
            // entitled to see what the amount is made of, and for an in-kind campaign that is the fee per
            // participant and the count it was multiplied by (#514).
            influencerCost: latest.influencerCost,
            serviceFee: latest.serviceFee,
            vatAmount: latest.vatAmount,
            vatRateBp: latest.vatRateBp,
            giftFeeAmount: latest.giftFeeAmount,
            giftParticipants: latest.giftParticipants,
            status: latest.status,
            reference: latest.reference,
            submittedAt: latest.submittedAt,
            reviewedAt: latest.reviewedAt,
            reviewNote: latest.reviewNote,
          }
        : null,
    };
  }

  /**
   * The three figures the billing screen's header draws, per currency.
   *
   * The frame's labels decide what each one counts, so they are read here rather than invented:
   *
   * - `reserved` is «مبالغ محجوزة لحملات جارية»: money committed to campaigns that have not paid yet. From the
   *   brand's side the money is committed the moment the settlements are agreed, so a campaign awaiting
   *   payment is in - hiding it until a receipt is approved would show a brand less committed than it is.
   *   `reservedStates` travels with the figure so the tile's caption can name what it covers.
   * - `paidThisQuarter` is «إجمالي المدفوعات (هذا الربع)»: approved receipts whose approval date is inside the
   *   current calendar quarter, which is `reviewed_at` - the same rule the money report uses, because the
   *   quarter a payment belongs to is the quarter it was approved in, not the quarter it was filed in.
   * - `walletAvailable` is «الرصيد المتاح بالحساب», read from the ledger the wallet screen reads.
   *
   * One row per currency, never a total across them: the platform prices in more than one currency and
   * nothing converts, so a single figure would be an invented exchange rate.
   */
  async billingSummary(brand: BrandContext) {
    // The country lives on the branch, not the brand: the quarter is measured on the operating day of the
    // country the brand actually operates in. A brand with no branch falls back to the platform default.
    const [firstBranch] = await this.db
      .select({ countryCode: schema.branches.countryCode })
      .from(schema.branches)
      .where(eq(schema.branches.brandId, brand.brandId))
      .limit(1);
    const { from, to, fromDay, toDay, label } = quarterWindow(firstBranch?.countryCode);
    // A campaign that has paid is not reserved, so the receipt is what decides, not the status.
    //
    // Scoped like every other brand read. The route is finance-roles only today, so branch staff cannot reach it and
    // nothing leaks now - but a role list is the kind of thing that changes in an afternoon, and these two figures are
    // the whole brand's money. The scope is applied here rather than left to the guard so the read is right whatever
    // the role list says tomorrow.
    const scope = campaignScopeOf(brand);
    const candidates = await this.db
      .select({ id: schema.campaigns.id })
      .from(schema.campaigns)
      .where(
        and(
          eq(schema.campaigns.brandId, brand.brandId),
          inArray(schema.campaigns.status, RESERVED_STATES),
          ...(scope ? [scope] : []),
        ),
      );
    const committed = candidates.length ? await this.summaries(candidates.map((row) => row.id), brand) : { items: [] };
    const reserved = new Map<string, number>();
    for (const item of committed.items) {
      if (item.payment?.status === 'APPROVED') continue;
      if (item.totalDue == null) continue;
      reserved.set(item.currency, (reserved.get(item.currency) ?? 0) + item.totalDue);
    }
    const paid = rows<{ currency: string; amount: number }>(
      await this.db.execute(sql`
        select currency, coalesce(sum(amount), 0)::int as amount
        from ${schema.campaignPayments}
        where campaign_id in (
            select c.id from ${schema.campaigns} c
             where c.brand_id = ${brand.brandId} and ${campaignScopeSql(brand, 'c')}
          )
          and status = 'APPROVED' and reviewed_at >= ${from} and reviewed_at < ${to}
        group by currency
        order by currency
      `),
    );
    const wallet = await this.brandLedger.read(brand.brandId);
    const currencies = new Set<string>([
      ...reserved.keys(),
      ...paid.map((row) => row.currency),
      ...wallet.currencies.map((row) => row.currency),
    ]);
    return {
      quarter: { from: from.toISOString(), to: to.toISOString(), fromDay, toDay, label },
      reservedStates: [...RESERVED_STATES],
      currencies: [...currencies].sort().map((currency) => ({
        currency,
        reserved: reserved.get(currency) ?? 0,
        paidThisQuarter: paid.find((row) => row.currency === currency)?.amount ?? 0,
        walletAvailable: wallet.currencies.find((row) => row.currency === currency)?.available ?? 0,
      })),
    };
  }

  /** A brand submits its transfer receipt. The amount comes from the server's arithmetic. */
  async submit(campaignId: string, brand: BrandContext, userId: string, body: z.infer<typeof submitReceiptSchema>) {
    const campaign = await this.campaign(campaignId, brand);
    // One computation, the same one the brand's summary shows: the fee and VAT come from the country this
    // campaign's branches name, with the global rate only as the fallback.
    const billing = await this.settings.get('billing');
    // Only the bank transfer needs a destination the platform publishes, because a transfer has to be addressed to
    // an account. An InstaPay or wallet receipt is the brand's claim about money she already sent, and the fact
    // that makes it findable is the one the schema above already demands: the address or the wallet it came from.
    // The platform's own InstaPay address and wallet numbers decide whether a screen offers those methods
    // (`methodsAvailable`), not whether a claim about a transfer already made can be filed - a receipt filed
    // while the console field was empty is still a real transfer the admin has to be able to match.
    if (body.method === 'TRANSFER' && !receiptDestinationConfigured(billing, 'TRANSFER')) {
      throw new BadRequestException({
        code: 'PAYMENT_DESTINATION_NOT_CONFIGURED',
        message: 'The transfer account is not configured yet',
        method: body.method,
      });
    }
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
    if (cost.influencerCost === 0 && offersCash(campaign.compensation)) {
      // The way out is named in the refusal: a campaign that closed its answers with nobody accepted can be
      // reopened (#441), and a brand told only that it cannot pay would reasonably conclude it cannot do
      // anything at all.
      throw new ConflictException(
        'No influencer has agreed a price on this campaign, so there is nothing to pay. Reopen the answers to invite again, or cancel the campaign.',
      );
    }
    // The same figures the summary showed the brand, because it is the same function.
    const amounts = await this.priceCampaign(campaign);
    if (!offersCash(campaign.compensation) && amounts.giftFeeAmount === null) {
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
          // What a gift or voucher bill was charged on, kept with the total it explains.
          giftFeeAmount: 'giftFeeAmount' in amounts ? amounts.giftFeeAmount : null,
          giftParticipants: 'giftParticipants' in amounts ? amounts.giftParticipants : 0,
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
      //
      // Read first, then update: Postgres returns the new row, not the one it replaced, and the state an
      // invitation moved *from* is half of what the trail is for. Each row that moved gets its own event,
      // because this is a person's receipt closing somebody's invitation, not a sweep with no author.
      const closingResponses = await tx
        .select({
          id: schema.invitations.id,
          influencerId: schema.invitations.influencerId,
          status: schema.invitations.status,
          offerNet: schema.invitations.offerNet,
          proposedNet: schema.invitations.proposedNet,
        })
        .from(schema.invitations)
        .where(
          and(
            eq(schema.invitations.campaignId, campaignId),
            // A late addition answers to its own top-up, not to this receipt: expiring it here would kill an
            // agreement the influencer already made.
            eq(schema.invitations.lateAddition, false),
            inArray(schema.invitations.status, ['PENDING', 'PRICED', 'ACCEPTED']),
          ),
        );
      if (closingResponses.length > 0) {
        await tx
          .update(schema.invitations)
          .set({ status: 'EXPIRED' })
          .where(inArray(schema.invitations.id, closingResponses.map((row) => row.id)));
      }
      // The brand's own act, so it is written under the brand's organization and readable by it: the
      // money path starts here, and "who said they had paid, when, and for how much" is the first
      // question anyone asks about it.
      const [organization] = await tx
        .select({ organizationId: schema.brands.organizationId })
        .from(schema.brands)
        .where(eq(schema.brands.id, brand.brandId));
      for (const row of closingResponses) {
        await recordAudit(tx as unknown as Db, {
          scope: 'BRAND',
          organizationId: organization?.organizationId ?? null,
          actorUserId: userId,
          action: 'INVITATION_EXPIRED',
          subjectKind: 'INVITATION',
          subjectId: row.id,
          from: { status: row.status },
          to: { status: 'EXPIRED' },
          metadata: {
            campaignId,
            influencerId: row.influencerId,
            amount: row.proposedNet ?? row.offerNet ?? null,
            currency: payment.currency,
            reason: 'CAMPAIGN_PAID',
            paymentId: payment.id,
          },
        });
      }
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
    await this.emitNotificationBestEffort('PAYMENT_NOTIFICATION_FAILED', payment.id, () =>
      paymentSubmittedRows(this.db, campaignId, payment.id),
    );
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
    await this.notifications.deliver(staged);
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
    // Who a top-up is for. Approving money for an unnamed person is the wrong shape for a review queue: the
    // reviewer's job is to check that this amount goes to this person for this work, so the covered agreements
    // travel on the row itself rather than behind a second read the console would have to guess at.
    const topupIds = rows.filter((row) => row.kind === 'TOPUP').map((row) => row.id);
    const covered = topupIds.length === 0 ? [] : await this.db
      .select({
        paymentId: schema.invitations.topupPaymentId,
        invitationId: schema.invitations.id,
        influencerId: schema.invitations.influencerId,
        displayName: schema.influencers.displayName,
        offerNet: schema.invitations.offerNet,
        proposedNet: schema.invitations.proposedNet,
        priceApprovedAt: schema.invitations.priceApprovedAt,
      })
      .from(schema.invitations)
      .innerJoin(schema.influencers, eq(schema.influencers.id, schema.invitations.influencerId))
      .where(inArray(schema.invitations.topupPaymentId, topupIds));
    // Her handle, read separately rather than joined: an influencer with several accounts would otherwise
    // multiply the row into one line per account, and the queue would say a top-up pays two people.
    const handles = new Map<string, string>();
    if (covered.length > 0) {
      const accounts = await this.db
        .select({ influencerId: schema.influencerAccounts.influencerId, handle: schema.influencerAccounts.handle })
        .from(schema.influencerAccounts)
        .where(inArray(schema.influencerAccounts.influencerId, [...new Set(covered.map((row) => row.influencerId))]));
      for (const account of accounts) if (!handles.has(account.influencerId)) handles.set(account.influencerId, account.handle);
    }
    const coveredByPayment = new Map<string, Array<{ invitationId: string; influencerId: string; displayName: string; handle: string | null; offerNet: number | null }>>();
    for (const row of covered) {
      if (!row.paymentId) continue;
      const list = coveredByPayment.get(row.paymentId) ?? [];
      // The amount the reviewer checks against the receipt is the one the agreement produced, not the offer
      // alone: a counter the brand approved is what she is owed.
      const agreed = row.priceApprovedAt && row.proposedNet !== null ? row.proposedNet : row.offerNet;
      list.push({ invitationId: row.invitationId, influencerId: row.influencerId, displayName: row.displayName, handle: handles.get(row.influencerId) ?? null, offerNet: agreed });
      coveredByPayment.set(row.paymentId, list);
    }
    return {
      items: rows.map((row) => ({
        ...row,
        feeAmount: row.budget === null ? null : row.amount - row.budget,
        // Null on a campaign payment: there is no covered agreement to name, the payment is the campaign's.
        coveredInvitations: row.kind === 'TOPUP' ? (coveredByPayment.get(row.id) ?? []) : null,
      })),
      total: count,
      limit: QUEUE_LIMIT,
    };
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
    // Paying out of the balance is spend, so a brand on its way out cannot do it: the closure request froze new
    // commitments, and this is the second of the three places that would otherwise let it keep going. Read
    // BEFORE the transaction opens: a transaction holds a pool connection, and asking this on `this.db` from
    // inside it makes the query wait for the connection the transaction is holding - the hang that took shard 1
    // red on the first CI run of this branch.
    await this.closure.assertCanSpend(brand.brandId, 'BALANCE');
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
          giftFeeAmount: 'giftFeeAmount' in cost ? cost.giftFeeAmount : null,
          giftParticipants: 'giftParticipants' in cost ? cost.giftParticipants : 0,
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
    await this.notifications.deliver(staged);
    return paid;
  }

  topupQuote(campaignId: string, brand: BrandContext) {
    return this.topups.topupQuote(campaignId, brand);
  }

  submitTopup(campaignId: string, brand: BrandContext, userId: string, funding: TopupFunding) {
    return this.topups.submitTopup(campaignId, brand, userId, funding);
  }

  async review(paymentId: string, adminUserId: string, decision: 'APPROVED' | 'REJECTED', note?: string) {
    // A top-up is decided by its own path: it never moves the campaign's state, and it completes the late
    // agreements it covers. Everything below is the campaign payment's review, unchanged.
    const [kindRow] = await this.db.select({ kind: schema.campaignPayments.kind }).from(schema.campaignPayments).where(eq(schema.campaignPayments.id, paymentId));
    if (kindRow?.kind === 'TOPUP') return this.topups.reviewTopup(paymentId, adminUserId, decision, note);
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
        // The in-kind fee becomes final here, so this is where each participant it was charged for gets a row.
        // The payment charged `giftFeeAmount` per completed participant; the rows name them, so the fee can be
        // read per person and a later receipt cannot charge the same participant again.
        if (!offersCash(campaign.compensation)) {
          const completed = await tx
            .select({ id: schema.invitations.id })
            .from(schema.invitations)
            .where(
              and(
                eq(schema.invitations.campaignId, payment.campaignId),
                eq(schema.invitations.status, 'COMPLETED'),
                eq(schema.invitations.lateAddition, false),
              ),
            );
          await this.pricing.recordGiftFeeAccruals(tx as unknown as Db, {
            campaignId: payment.campaignId,
            paymentId,
            invitationIds: completed.map((row) => row.id),
            amount: payment.giftFeeAmount,
            currency: payment.currency,
          });
        }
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
    await this.notifications.deliver(staged);
    await this.emitNotificationBestEffort('PAYMENT_NOTIFICATION_FAILED', paymentId, () =>
      paymentReviewedRows(this.db, paymentId, decision, note ?? null),
    );
    return decided;
  }
}
