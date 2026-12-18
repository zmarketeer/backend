import { z } from 'zod';

/**
 * What a campaign's settlement ledger answers, in one place because two routes serve it: the brand's own
 * campaign and the platform's view of it. Amounts are in the campaign's own currency, and a campaign has
 * exactly one, so nothing here is ever summed across currencies.
 */
export const settlementRowSchema = z.object({
  id: z.string().uuid(),
  invitationId: z.string().uuid(),
  influencerId: z.string().uuid(),
  influencerName: z.string(),
  amount: z.number().int(),
  // How much of this row has been sent. Equal to `amount` on a PAID row; less on a row a withdrawal
  // paid in part, which stays PAYABLE and owes the difference.
  paidAmount: z.number().int(),
  currency: z.string(),
  basis: z.enum(['OFFER_ACCEPTED', 'COUNTER_APPROVED']),
  status: z.enum(['ACCRUED', 'PAYABLE', 'PAID', 'VOID', 'REVERSED']),
  agreedAt: z.coerce.date(),
  payableAt: z.coerce.date().nullable(),
  paidAt: z.coerce.date().nullable(),
  paymentReference: z.string().nullable(),
  voidedAt: z.coerce.date().nullable(),
  voidReason: z.string().nullable(),
  // Why a row that was payable is not payable any more, in the words the person reads. Null when nothing
  // took it away.
  unpayableReason: z.string().nullable(),
  reversalOfId: z.string().uuid().nullable(),
});

export const settlementLedgerSchema = z.object({
  campaignId: z.string().uuid(),
  currency: z.string(),
  /** Null when the campaign never recorded a budget: not set is not zero, and no remainder exists without one. */
  budget: z.number().int().nullable(),
  totals: z.object({
    committed: z.number().int(),
    accrued: z.number().int(),
    payable: z.number().int(),
    paid: z.number().int(),
    remaining: z.number().int().nullable(),
  }),
  rows: z.array(settlementRowSchema),
  // What went back to the brand when the campaign closed. Null until it closes, and for a campaign that
  // never paid in: a missing release is not a release of zero.
  release: z
    .object({
      released: z.number().int(),
      unusedBudget: z.number().int(),
      feeDifference: z.number().int(),
      settled: z.number().int(),
      feePaid: z.number().int(),
      feeOnSettled: z.number().int(),
      accruedAtClose: z.number().int(),
      closedPath: z.string(),
      createdAt: z.coerce.date(),
    })
    .nullable(),
});

/** Marking a row paid: the reference is the transfer's own, when there is one. */
export const markSettlementPaidSchema = z.object({
  paymentReference: z.string().trim().max(200).nullable().default(null),
});

/** Voiding a row: the reason is required, because a void with no reason cannot be explained later. */
/** Reversing a paid row: the reason is required and lives on the audit row, so it cannot be edited away. */
export const reverseSettlementSchema = z.object({
  reason: z.string().trim().min(1).max(500),
});

export const voidSettlementSchema = z.object({
  reason: z.string().trim().min(1).max(500),
});
