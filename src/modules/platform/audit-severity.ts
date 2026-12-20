/**
 * How bad an audit row is, derived from its action code rather than stored on the row.
 *
 * This is interpretation, not evidence. The row records what happened, who did it and when; the level is a
 * judgement about it, and a judgement that improves should improve for the whole trail rather than only for
 * rows written after the improvement. So it is computed at read time, from one table, in one place - the
 * console does not keep a copy, because two copies of a classification is how a screen and its API start
 * disagreeing about which rows are the security ones.
 *
 * The three levels answer three different questions, which is what keeps them honest:
 *   - CRITICAL: money moved, or a money record was written, without the evidence that should have preceded it.
 *   - WARNING: a person made a decision or destroyed something - a rejection, a removal, a cancellation.
 *   - INFO: everything else, including every ordinary create and edit.
 *
 * An action nobody has classified is INFO, deliberately: a new code must never arrive on a security tile
 * because someone forgot to classify it. If a new action is dangerous, it is classified in the same commit
 * that introduces it, and the test below fails until it is.
 */
export type AuditSeverity = 'INFO' | 'WARNING' | 'CRITICAL';

export const CRITICAL_ACTIONS: readonly string[] = [
  // A figure on a payment that cannot be reproduced from its own inputs, and a settlement that exists
  // without the approval that is supposed to create it: both mean the record and the money disagree.
  'PAYMENT_FIGURES_UNREPRODUCIBLE',
  'SETTLEMENT_ACCRUED_WITHOUT_APPROVAL',
  'SETTLEMENT_RETURNED_NO_COVERAGE',
  // Money moved back out, or a settled amount was undone after the fact.
  'BRAND_REFUNDED',
  'SETTLEMENT_REVERSED',
  'SETTLEMENT_VOIDED',
  // A refusal on a withdrawal: the person asked for their money and the platform said no.
  'WITHDRAWAL_APPROVAL_REFUSED',
];

export const WARNING_ACTIONS: readonly string[] = [
  // Decisions a person took that another person feels.
  'PAYMENT_REJECTED',
  'INVITATION_PRICE_REJECTED',
  'SETTLEMENT_PAY_REFUSED',
  // Destructive: the thing is gone or cancelled.
  'CAMPAIGN_DELETED',
  'GROUP_DELETED',
  'MEMBER_REMOVED',
  'INVITATION_CANCELED',
  // Money approved, verified or paid out.
  'PAYMENT_APPROVED',
  'PAYMENT_VERIFIED',
  'PAYMENT_TOPUP_SUBMITTED',
  'SETTLEMENT_PAID',
  'WITHDRAWAL_APPROVED',
  'WITHDRAWAL_REQUESTED',
  // A release that was skipped is the thing an operator wants to see named.
  'CAMPAIGN_RELEASE_SKIPPED',
];

const CRITICAL = new Set(CRITICAL_ACTIONS);
const WARNING = new Set(WARNING_ACTIONS);

export function severityOf(action: string): AuditSeverity {
  if (CRITICAL.has(action)) return 'CRITICAL';
  if (WARNING.has(action)) return 'WARNING';
  return 'INFO';
}

/** Every action the backend writes, so a test can prove each one is classified on purpose. */
export const CLASSIFIED_ACTIONS = [...CRITICAL_ACTIONS, ...WARNING_ACTIONS].sort();
