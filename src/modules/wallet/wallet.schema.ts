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
export const currencyFiguresSchema = z.object({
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

/** The figures without the fees: what the ledger computes, before a screen's prices are joined onto it. */
export type CurrencyFigures = z.infer<typeof currencyFiguresSchema>;

/**
 * One currency as the wallet route answers it: the ledger's figures plus what each rail charges to move them out.
 *
 * The fees are separate from the figures on purpose - the ledger knows nothing about prices - and a null is a rail
 * nobody has priced, which is zero - free is the default, and a number the screen can print is worth more than a
 * gap it has to interpret.
 */
export const currencyWalletSchema = currencyFiguresSchema.extend({
  withdrawalFees: z.record(z.enum(WITHDRAWAL_METHODS), z.number().int()),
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
  /** What left her wallet. */
  amount: z.number().int(),
  /** The rail's charge as it stood when this was requested: a snapshot, so a later price change cannot rewrite it. */
  feeAmount: z.number().int(),
  method: z.enum(WITHDRAWAL_METHODS),
  // Exactly one of these is filled, the one the method needs.
  iban: z.string().nullable(),
  instapayAddress: z.string().nullable(),
  // The provider list left the withdraw screen on 11 December, so nothing collects it and a read that
  // carried it would print a blank the console cannot fill. The rail is the method and the number.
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
  /**
   * The tax on this line, computed from the rate rather than left to the reader, and the gross it makes.
   * Null when no rate is set: an unset rate is not a rate of zero, so there is no tax to state and no gross
   * to claim.
   */
  taxAmount: z.number().int().nullable(),
  gross: z.number().int().nullable(),
  /**
   * True when this line is the statement frozen at the campaign's close rather than a live reading of the
   * ledger. A frozen line cannot move afterwards, which is what makes the document a document.
   */
  frozen: z.boolean(),
});

/**
 * Her invoices: one per line that owes her money or has paid her, newest first, and one total per currency.
 *
 * There is never a single total across currencies: a campaign is paid in its own currency and nothing converts,
 * so one figure would need an exchange rate nobody supplied.
 */
export const settlementInvoicesSchema = z.object({
  items: z.array(settlementInvoiceSchema),
  totals: z.array(
    z.object({
      currency: z.string().length(3),
      amount: z.number().int(),
      taxAmount: z.number().int().nullable(),
      gross: z.number().int().nullable(),
    }),
  ),
});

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
  walletPhone: z.string().nullable(),
  display: z.string(),
  lastUsedAt: z.coerce.date(),
});

export const savedDestinationsSchema = z.object({ items: z.array(savedDestinationSchema) });

/**
 * The destination rules, written once here because the screen and the API have to agree on them: the
 * screen refuses a bad number before it is posted, and the API refuses it again, because a request sent
 * straight to the API never sees the screen. The sentences below are the ones the screen already shows,
 * so a refusal from either side reads the same to her.
 *
 * Normalisation is part of the rule, not a nicety: a number typed with spaces or hyphens is the same
 * number, and storing it unnormalised would make the same destination look like two.
 */
export const IBAN_SHAPE = /^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$/;

/** An Egyptian mobile as the wallets write it: 01, then one of 0, 1, 2 or 5, then eight digits. */
export const EG_WALLET_PHONE = /^01[0125][0-9]{8}$/;

/** Strip every space and hyphen and upper-case: what she typed and what we store are one string. */
export function normalizeIban(raw: string): string {
  return raw.replace(/[\s-]/g, '').toUpperCase();
}

/**
 * The local Egyptian form of a mobile, from the shapes people actually type: +20, 0020, or a bare 20
 * in front of the number. Anything already local is left alone.
 */
export function normalizeWalletPhone(raw: string): string {
  const bare = raw.replace(/[\s()-]/g, '');
  if (bare.startsWith('+20')) return `0${bare.slice(3)}`;
  if (bare.startsWith('0020')) return `0${bare.slice(4)}`;
  if (bare.startsWith('20') && bare.length === 12) return `0${bare.slice(2)}`;
  return bare;
}

/**
 * ISO 7064 mod-97, the check digits every IBAN carries: move the first four characters to the end,
 * replace each letter with its two-digit value (A=10 to Z=35), and the whole number must leave 1.
 *
 * The remainder is built digit by digit rather than as one integer, because a 34-character IBAN is a
 * 70-digit number and JavaScript would round it into a wrong answer.
 */
export function ibanChecksumOk(iban: string): boolean {
  const moved = `${iban.slice(4)}${iban.slice(0, 4)}`;
  let remainder = 0;
  for (const character of moved) {
    const digits = /[A-Z]/.test(character) ? String(character.charCodeAt(0) - 55) : character;
    for (const digit of digits) remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder === 1;
}

/** An InstaPay handle: one @ with something on each side and no whitespace inside it. */
export function instapayShapeOk(address: string): boolean {
  const parts = address.split('@');
  return parts.length === 2 && parts[0].length > 0 && parts[1].length > 0 && !/\s/.test(address);
}

/**
 * The three rails, validated once. A withdrawal typed by hand and a saved payout method are the same claim
 * about where money goes, so they are refused for the same reasons.
 */
function railIssues(
  value: { method?: (typeof WITHDRAWAL_METHODS)[number]; iban?: string; instapayAddress?: string; walletProvider?: string; walletPhone?: string },
  ctx: z.RefinementCtx,
) {
  const has = (key: 'iban' | 'instapayAddress' | 'walletProvider' | 'walletPhone') => value[key] !== undefined;
    if (value.method === 'BANK_TRANSFER') {
      if (!has('iban')) {
        ctx.addIssue({ code: 'custom', path: ['iban'], message: 'اكتب رقم الآيبان اللي هنحوّل عليه' });
      } else if (!IBAN_SHAPE.test(value.iban as string)) {
        ctx.addIssue({ code: 'custom', path: ['iban'], message: 'رقم الآيبان مش كامل: حرفين الدولة، وبعدهم الأرقام، من غير مسافات.' });
      } else if (!ibanChecksumOk(value.iban as string)) {
        ctx.addIssue({ code: 'custom', path: ['iban'], message: 'رقم الآيبان مش متطابق، فيه خانة غلط. راجعيه من البنك.' });
      }
      if (has('instapayAddress')) ctx.addIssue({ code: 'custom', path: ['instapayAddress'], message: 'عنوان إنستاباي مش للتحويل البنكي' });
      if (has('walletProvider') || has('walletPhone')) ctx.addIssue({ code: 'custom', path: ['walletProvider'], message: 'المحفظة مش للتحويل البنكي' });
    } else if (value.method === 'INSTAPAY') {
      if (!has('instapayAddress')) {
        ctx.addIssue({ code: 'custom', path: ['instapayAddress'], message: 'اكتبي عنوان إنستاباي اللي هنحوّل عليه.' });
      } else if (!instapayShapeOk(value.instapayAddress as string)) {
        ctx.addIssue({ code: 'custom', path: ['instapayAddress'], message: 'عنوان إنستاباي بيتكتب بالشكل name@instapay.' });
      }
      if (has('iban')) ctx.addIssue({ code: 'custom', path: ['iban'], message: 'الآيبان للتحويل البنكي بس' });
      if (has('walletProvider') || has('walletPhone')) ctx.addIssue({ code: 'custom', path: ['walletProvider'], message: 'المحفظة مش لإنستاباي' });
    } else {
      if (!has('walletPhone')) {
        ctx.addIssue({ code: 'custom', path: ['walletPhone'], message: 'اكتبي رقم المحفظة.' });
      } else if (!EG_WALLET_PHONE.test(value.walletPhone as string)) {
        ctx.addIssue({ code: 'custom', path: ['walletPhone'], message: 'رقم المحفظة لازم يكون موبايل مصري، زي 01012345678.' });
      }
      if (has('iban')) ctx.addIssue({ code: 'custom', path: ['iban'], message: 'الآيبان للتحويل البنكي بس' });
      if (has('instapayAddress')) ctx.addIssue({ code: 'custom', path: ['instapayAddress'], message: 'عنوان إنستاباي مش للمحفظة' });
    }
}

/**
 * A withdrawal request. The amount is hers to type; the destination belongs to the method, so a
 * request that carries two rails' fields is refused rather than silently half-used.
 *
 * The order is the order she meets them: the amount, then the field her chosen rail needs, then a
 * refusal for the other rail's field. A shape error comes before the checksum, because a number of the
 * wrong length cannot have a checksum worth computing.
 */
export const requestWithdrawalSchema = z
  .object({
    amount: z.number().int().positive(),
    currency: z.string().trim().length(3),
    method: z.enum(WITHDRAWAL_METHODS).optional(),
    // A saved method, chosen instead of retyping its rail. When it is given the rail fields below are read
    // from the row, and the method comes with it.
    payoutMethodId: z.string().uuid().optional(),
    iban: z.string().transform(normalizeIban).optional(),
    instapayAddress: z.string().trim().min(1).max(120).optional(),
    walletProvider: z.enum(WALLET_PROVIDERS).optional(),
    walletPhone: z.string().transform(normalizeWalletPhone).optional(),
    /**
     * The fee the screen showed her, so a price that moved between the quote and the confirm is refused instead of
     * silently charged. Optional: a caller that never quoted a fee is not lying about one, it simply did not ask.
     */
    expectedFee: z.number().int().min(0).optional(),
  })
  .superRefine((value, ctx) => {
    // A saved method carries its own rail, so the rail rules below only apply when she is typing one in.
    if (value.payoutMethodId) {
      if (value.method !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['method'], message: 'اختاري طريقة محفوظة أو اكتبي تفاصيلها، مش الاتنين' });
      }
      return;
    }
    if (value.method === undefined) {
      ctx.addIssue({ code: 'custom', path: ['method'], message: 'اختاري طريقة السحب' });
      return;
    }
    railIssues(value, ctx);
  });

/** Approving is the transfer's own reference: an approval with no reference is a payout nobody can trace. */
export const approveWithdrawalSchema = z.object({ transferReference: z.string().trim().min(1).max(120) });

/** Refusing, or a transfer that did not go through: the reason is required, because a person reads it. */
export const rejectWithdrawalSchema = z.object({ reason: z.string().trim().min(1).max(500) });

export const withdrawalQueueQuerySchema = z.object({ status: z.enum(WITHDRAWAL_STATES).optional() });

/** A saved payout method as she sees it: the rail masked, and which one the form will prefill from. */
export const payoutMethodSchema = z.object({
  id: z.string(),
  method: z.enum(WITHDRAWAL_METHODS),
  label: z.string().nullable(),
  display: z.string(),
  isDefault: z.boolean(),
  createdAt: z.string(),
});

export const payoutMethodListSchema = z.object({ items: z.array(payoutMethodSchema) });

export const addPayoutMethodSchema = z
  .object({
    method: z.enum(WITHDRAWAL_METHODS),
    label: z.string().trim().min(1).max(60).optional(),
    iban: z.string().transform(normalizeIban).optional(),
    instapayAddress: z.string().trim().min(1).max(120).optional(),
    walletProvider: z.enum(WALLET_PROVIDERS).optional(),
    walletPhone: z.string().transform(normalizeWalletPhone).optional(),
    isDefault: z.boolean().optional(),
  })
  .superRefine((value, ctx) => railIssues(value, ctx));

export const payoutMethodRemovedSchema = z.object({ id: z.string(), removed: z.boolean() });

export const brandWalletFigureSchema = z.object({
  currency: z.string().length(3),
  received: z.number().int(),
  spent: z.number().int(),
  released: z.number().int(),
  returned: z.number().int(),
  refunded: z.number().int(),
  available: z.number().int(),
});

export const brandWalletSchema = z.object({ currencies: z.array(brandWalletFigureSchema) });

export const brandLedgerEntryBaseSchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(['TRANSFER_IN', 'SPEND', 'RELEASE', 'RETURN', 'REFUND']),
  amount: z.number().int(),
  currency: z.string().length(3),
  reason: z.string(),
  externalRef: z.string().nullable(),
  occurredAt: z.coerce.date(),
  campaignId: z.string().uuid().nullable(),
});

/** A brand's request to leave, as the console and the brand both read it. */
export const brandClosureRequestSchema = z.object({
  id: z.string().uuid(),
  brandId: z.string().uuid(),
  requestedByUserId: z.string().uuid().nullable(),
  reason: z.string().nullable(),
  // Per currency, as it stood when the request was written: nothing on this platform converts.
  balance: z.array(z.object({ currency: z.string(), available: z.number().int() })),
  status: z.enum(['PENDING', 'REVIEWED', 'RETURNED', 'WITHDRAWN']),
  reviewedByUserId: z.string().uuid().nullable(),
  reviewedAt: z.string().datetime().nullable(),
  refundEntryId: z.string().uuid().nullable(),
  withdrawnAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
