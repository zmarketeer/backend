import { z } from 'zod';

/**
 * The wallet's shapes, in one place because two surfaces bind to them: the influencer's app asks for a
 * withdrawal and reads her balance, and the console's queue answers it. The Arabic sentences are the
 * ones the app shows, written here rather than rebuilt in a view, the same way every other refusal a
 * person reads is written by the API that refuses.
 */

export const WITHDRAWAL_METHODS = ['BANK_TRANSFER', 'INSTAPAY', 'WALLET'] as const;
export const WALLET_PROVIDERS = ['VODAFONE_CASH', 'ORANGE_CASH', 'WE_PAY', 'ETISALAT_CASH', 'BANK_WALLET'] as const;
export const WITHDRAWAL_STATES = ['REQUESTED', 'APPROVED', 'REJECTED', 'FAILED'] as const;

/**
 * One currency's figures. A wallet is a set of currencies, never one total: a settlement is in the
 * campaign's currency and nothing converts, so adding EGP to SAR would invent an exchange rate.
 *
 * - `available` is what she can ask for now: delivered work on campaigns the brand has paid for, minus
 *   the part still inside its hold and minus what open requests are holding.
 * - `held` is that same money while its hold runs, so the screen can say when it becomes available
 *   instead of leaving her to wonder why `payable` is larger than what she can ask for.
 * - `payable` is that same figure before the reservations, so the screen can show both halves.
 * - `awaitingBrandPayment` is work that is done and owed, but the brand has not paid the platform for
 *   that campaign yet. It is money the ledger owes and she cannot withdraw, so it is named rather than
 *   folded into a number she would try to withdraw from.
 * - `accrued` is an agreement whose work has not been recorded yet.
 * - `paid` is what has been sent to her, all time.
 */
export const currencyWalletSchema = z.object({
  currency: z.string().length(3),
  available: z.number().int(),
  payable: z.number().int(),
  reserved: z.number().int(),
  // The part of `payable` still inside the wait that starts when a line becomes payable. It is not a
  // stored state: a line is held while now is inside its own window, computed when the wallet is read.
  held: z.number().int(),
  awaitingBrandPayment: z.number().int(),
  accrued: z.number().int(),
  paid: z.number().int(),
  minimumWithdrawal: z.number().int(),
});

export type CurrencyWallet = z.infer<typeof currencyWalletSchema>;

export const walletSchema = z.object({
  currencies: z.array(currencyWalletSchema),
  // The floor as the platform has set it, repeated at the top because the screen states it before she
  // types, and an account with no balance yet still has a minimum to be told.
  minimumWithdrawal: z.number().int(),
});

export const withdrawalSchema = z.object({
  id: z.string().uuid(),
  currency: z.string().length(3),
  amount: z.number().int(),
  method: z.enum(WITHDRAWAL_METHODS),
  // Exactly one of these is filled, the one the method needs.
  iban: z.string().nullable(),
  instapayAddress: z.string().nullable(),
  walletProvider: z.enum(WALLET_PROVIDERS).nullable(),
  walletPhone: z.string().nullable(),
  status: z.enum(WITHDRAWAL_STATES),
  requestedAt: z.coerce.date(),
  decidedAt: z.coerce.date().nullable(),
  transferReference: z.string().nullable(),
  decisionReason: z.string().nullable(),
});

/**
 * The wallet behind a request, for the admin deciding it: the same ledger figures her own route reads,
 * one entry per currency she has rows in and never summed.
 *
 * `reserved` includes the request being viewed while it is still open, which is why the screen says so
 * beside the amount: the request's own amount is part of the hold, not a second charge on top of it.
 */
export const adminWithdrawalWalletSchema = z.object({
  currencies: z.array(
    z.object({
      currency: z.string().length(3),
      available: z.number().int(),
      reserved: z.number().int(),
      // The part of `payable` still inside the wait after its campaign ended. Without it an admin sees
      // payable larger than available and nothing on the row that explains the gap.
      held: z.number().int(),
      payable: z.number().int(),
      awaitingBrandPayment: z.number().int(),
      paid: z.number().int(),
    }),
  ),
});

/** A row in the console's queue: the request, and who is behind it. */
export const adminWithdrawalSchema = withdrawalSchema.extend({
  influencerId: z.string().uuid(),
  influencerName: z.string(),
  decidedByName: z.string().nullable(),
});

/**
 * The request read on its own, with her wallet behind it. The wallet rides only on this shape: the queue
 * draws a list of requests and reading every influencer's ledger to fill it would be a cost the screen
 * never shows. Absent rather than zeroed when the wallet could not be computed, so the request still
 * answers and the screen says the balance could not be read instead of drawing a zero.
 */
export const adminWithdrawalDetailSchema = adminWithdrawalSchema.extend({
  wallet: adminWithdrawalWalletSchema.optional(),
});

/**
 * One settlement line as an invoice.
 *
 * Every figure here is read off the line and its campaign when it is asked for: an invoice is a view of
 * the ledger, not a second copy of the money, so it cannot drift from what she is actually owed.
 *
 * - `commissionBp` and `commissionAmount` are a stated zero. The platform charges the brand, not her, so
 *   there is no rate to read; if that ever changes it becomes a setting, not a constant in here.
 * - `campaignValue` is the campaign's own budget as the brand set it, and is null on a campaign that
 *   never carried one. It is the campaign's figure, not hers.
 * - `taxRateBp` comes from the country's setting, and is null when the campaign has no branch, its
 *   branches span countries, or no rate is set. Null is not zero: unset is not a rate of nothing.
 */
export const settlementInvoiceSchema = z.object({
  invoiceNumber: z.string(),
  settlementId: z.string().uuid(),
  issuedAt: z.coerce.date(),
  status: z.enum(['PAYABLE', 'PAID']),
  currency: z.string().length(3),
  brandName: z.string(),
  campaignName: z.string(),
  campaignValue: z.number().int().nullable(),
  commissionBp: z.number().int(),
  commissionAmount: z.number().int(),
  amount: z.number().int(),
  net: z.number().int(),
  taxCountryCode: z.string().nullable(),
  taxRateBp: z.number().int().nullable(),
});

/** Her invoices: one per line that owes her money or has paid her, newest first. */
export const settlementInvoicesSchema = z.object({ items: z.array(settlementInvoiceSchema) });

/**
 * One row of her ledger, as the transaction log draws it: money arriving, or money asked for.
 *
 * `amount` is signed, so a deposit is positive and a request is negative, and the list is never summed.
 * A campaign is paid in its own currency and nothing converts, so one total across EGP and SAR would be
 * a number with an invented exchange rate behind it.
 */
export const walletTransactionSchema = z.object({
  kind: z.enum(['DEPOSIT', 'WITHDRAWAL']),
  at: z.coerce.date(),
  amount: z.number().int(),
  currency: z.string().length(3),
  // Null on a request: a withdrawal is not against a campaign, it is against the whole wallet.
  campaignName: z.string().nullable(),
  // The campaign the line came from, so the log can open it. Null on a request, for the same reason.
  campaignId: z.string().uuid().nullable(),
  // When this line leaves the guarantee hold: the campaign's end plus the hours that were in force at that
  // end, the same instant the wallet's `held` figure is built from. Null on a request, and null on a line
  // whose campaign has no end date, which never releases.
  releaseAt: z.coerce.date().nullable(),
  status: z.enum(['PAYABLE', 'PAID', 'REQUESTED', 'APPROVED', 'REJECTED', 'FAILED']),
  // The same number the invoices read gives this line, so the log and the invoice cannot disagree.
  invoiceNumber: z.string().nullable(),
  settlementId: z.string().uuid().nullable(),
  withdrawalId: z.string().uuid().nullable(),
});

export const walletTransactionsSchema = z.object({ items: z.array(walletTransactionSchema) });

/**
 * A destination she has already used, so the withdraw screen offers it instead of asking her to retype
 * an IBAN. `display` is the masked string the screen prints; the rail's own fields ride along because her
 * history route already returns them and the request that follows needs them to be resubmitted.
 */
export const savedDestinationSchema = z.object({
  method: z.enum(WITHDRAWAL_METHODS),
  iban: z.string().nullable(),
  instapayAddress: z.string().nullable(),
  walletProvider: z.enum(WALLET_PROVIDERS).nullable(),
  walletPhone: z.string().nullable(),
  display: z.string(),
  lastUsedAt: z.coerce.date(),
});

export const savedDestinationsSchema = z.object({ items: z.array(savedDestinationSchema) });

/**
 * A withdrawal request. The amount is hers to type; the destination belongs to the method, so a
 * request that carries two rails' fields is refused rather than silently half-used.
 */
export const requestWithdrawalSchema = z
  .object({
    amount: z.number().int().positive(),
    currency: z.string().trim().length(3),
    method: z.enum(WITHDRAWAL_METHODS),
    iban: z.string().trim().min(1).max(34).optional(),
    instapayAddress: z.string().trim().min(1).max(120).optional(),
    walletProvider: z.enum(WALLET_PROVIDERS).optional(),
    walletPhone: z.string().trim().min(1).max(20).optional(),
  })
  .superRefine((value, ctx) => {
    const has = (key: 'iban' | 'instapayAddress' | 'walletProvider' | 'walletPhone') => value[key] !== undefined;
    if (value.method === 'BANK_TRANSFER') {
      if (!has('iban')) ctx.addIssue({ code: 'custom', path: ['iban'], message: 'اكتب رقم الآيبان اللي هنحوّل عليه' });
      if (has('instapayAddress')) ctx.addIssue({ code: 'custom', path: ['instapayAddress'], message: 'عنوان إنستاباي مش للتحويل البنكي' });
      if (has('walletProvider') || has('walletPhone')) ctx.addIssue({ code: 'custom', path: ['walletProvider'], message: 'المحفظة مش للتحويل البنكي' });
    } else if (value.method === 'INSTAPAY') {
      if (!has('instapayAddress')) ctx.addIssue({ code: 'custom', path: ['instapayAddress'], message: 'اكتب عنوان إنستاباي اللي هنحوّل عليه' });
      if (has('iban')) ctx.addIssue({ code: 'custom', path: ['iban'], message: 'الآيبان للتحويل البنكي بس' });
      if (has('walletProvider') || has('walletPhone')) ctx.addIssue({ code: 'custom', path: ['walletProvider'], message: 'المحفظة مش لإنستاباي' });
    } else {
      if (!has('walletProvider')) ctx.addIssue({ code: 'custom', path: ['walletProvider'], message: 'اختار المحفظة اللي هنحوّل عليها' });
      if (!has('walletPhone')) ctx.addIssue({ code: 'custom', path: ['walletPhone'], message: 'اكتب رقم المحفظة' });
      if (has('iban')) ctx.addIssue({ code: 'custom', path: ['iban'], message: 'الآيبان للتحويل البنكي بس' });
      if (has('instapayAddress')) ctx.addIssue({ code: 'custom', path: ['instapayAddress'], message: 'عنوان إنستاباي مش للمحفظة' });
    }
  });

/** Approving is the transfer's own reference: an approval with no reference is a payout nobody can trace. */
export const approveWithdrawalSchema = z.object({ transferReference: z.string().trim().min(1).max(120) });

/** Refusing, or a transfer that did not go through: the reason is required, because a person reads it. */
export const rejectWithdrawalSchema = z.object({ reason: z.string().trim().min(1).max(500) });

export const withdrawalQueueQuerySchema = z.object({ status: z.enum(WITHDRAWAL_STATES).optional() });
