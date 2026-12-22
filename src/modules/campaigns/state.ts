import { ConflictException } from '@nestjs/common';

export type CampaignStatusValue =
  | 'DRAFT'
  | 'AWAITING_APPROVAL'
  | 'COLLECTING_RESPONSES'
  | 'AWAITING_PAYMENT'
  | 'PAID_AWAITING_VERIFICATION'
  | 'ACTIVE'
  | 'PAUSED'
  | 'COMPLETED'
  | 'CANCELED';
export type InvitationStatusValue =
  | 'PENDING'
  | 'ACCEPTED'
  | 'PRICED'
  | 'DECLINED'
  | 'EXPIRED'
  | 'VISIT_BOOKED'
  | 'CHECKED_IN'
  | 'CONTENT_SUBMITTED'
  | 'PUBLISHED'
  | 'COMPLETED'
  | 'CANCELED';

export const CAMPAIGN_TRANSITIONS: Record<CampaignStatusValue, CampaignStatusValue[]> = {
  // A draft is submitted for approval; it cannot jump straight to ACTIVE, because going live is
  // what paying buys. The table mirrors what the service actually allows, so nobody reads it and
  // believes a shortcut exists.
  // Submitting is what sends the invitations: there is no platform review between a brand choosing its
  // influencers and those influencers hearing about it. AWAITING_APPROVAL stays for the campaigns that
  // were submitted under the old order and still have a review in front of them.
  DRAFT: ['COLLECTING_RESPONSES', 'AWAITING_APPROVAL', 'CANCELED'],
  // Legacy: a campaign waiting on the old first approval. Its approval sends the invitations too.
  AWAITING_APPROVAL: ['COLLECTING_RESPONSES', 'DRAFT', 'CANCELED'],
  // Invitations are out and influencers are answering. When the answers are closed the cost is final and
  // the brand owes it - see `costIsFinal` for the one place that decides what "closed" means.
  COLLECTING_RESPONSES: ['AWAITING_PAYMENT', 'DRAFT', 'CANCELED'],
  // The cost is final and unpaid. Paying does not start the campaign: it puts the receipt in front of
  // the platform, because the review exists to confirm the transfer landed rather than to trust a file.
  // ACTIVE stays reachable from here for the campaigns that were paid under the old order.
  // COLLECTING_RESPONSES is here for the campaign that closed its answers with nobody accepted (#441): the cost
  // is final at zero, nothing can be paid, and without this exit the only way out was to cancel and start again.
  // A brand who closed early to change the brief gets to reopen; one that means to abandon it still cancels.
  AWAITING_PAYMENT: ['PAID_AWAITING_VERIFICATION', 'ACTIVE', 'COLLECTING_RESPONSES', 'DRAFT', 'CANCELED'],
  // Money in, campaign deliberately not running. The one approval starts it. A receipt that fails the
  // check goes back to AWAITING_PAYMENT rather than DRAFT: the cost is still final and still owed, and
  // sending the brand back to a draft would throw away the invitations its money was for.
  PAID_AWAITING_VERIFICATION: ['ACTIVE', 'AWAITING_PAYMENT', 'CANCELED'],
  ACTIVE: ['PAUSED', 'COMPLETED', 'CANCELED'],
  PAUSED: ['ACTIVE', 'CANCELED'],
  COMPLETED: [],
  CANCELED: [],
};

export function assertCampaignTransition(from: CampaignStatusValue, to: CampaignStatusValue) {
  if (!CAMPAIGN_TRANSITIONS[from]?.includes(to)) {
    throw new ConflictException(`Campaign cannot move from ${from} to ${to}`);
  }
}

// Agreement and execution are two axes, not one chain. A person agrees to a deal and separately
// performs it, and the two can end differently: a visit that never happened must not read as a
// completed one, and a booked visit must never exist without an agreement behind it.
export type AgreementStatusValue =
  | 'PENDING'
  | 'ACCEPTED'
  | 'PRICED'
  | 'COMPLETED'
  | 'DECLINED'
  | 'EXPIRED'
  | 'CANCELED';
export type ExecutionStatusValue =
  | 'NOT_BOOKED'
  | 'BOOKED'
  | 'CHECKED_IN'
  | 'CONTENT_SUBMITTED'
  | 'CONTENT_APPROVED'
  | 'NO_SHOW'
  | 'CANCELED';

export const AGREEMENT_TRANSITIONS: Record<AgreementStatusValue, AgreementStatusValue[]> = {
  // A review with no price is agreed by accepting it; naming a price needs the brand's yes, and that
  // yes is what completes the agreement. Nothing moves to COMPLETED without one of those two paths.
  // Accepting the campaign's own offer settles the price on the spot, so acceptance is the agreement.
  // PRICED is only for a counter-offer, and it waits for the brand's approval. ACCEPTED stays in the
  // type for rows written before the split.
  PENDING: ['ACCEPTED', 'PRICED', 'COMPLETED', 'DECLINED', 'EXPIRED', 'CANCELED'],
  ACCEPTED: ['COMPLETED', 'CANCELED'],
  PRICED: ['COMPLETED', 'CANCELED'],
  COMPLETED: [],
  DECLINED: [],
  EXPIRED: [],
  CANCELED: [],
};

export const EXECUTION_TRANSITIONS: Record<ExecutionStatusValue, ExecutionStatusValue[]> = {
  // Booking opens the execution, so a booking can only be the first move of an agreed invitation.
  NOT_BOOKED: ['BOOKED', 'CANCELED'],
  // A booked visit either happens or it does not. NO_SHOW is the other ending, not a failure state.
  BOOKED: ['CHECKED_IN', 'NO_SHOW', 'CANCELED'],
  CHECKED_IN: ['CONTENT_SUBMITTED'],
  CONTENT_SUBMITTED: ['CONTENT_APPROVED'],
  CONTENT_APPROVED: [],
  NO_SHOW: [],
  CANCELED: [],
};

// What a campaign's capacity counts as a taken slot. A visit that never happened gives its slot back,
// which is the whole reason NO_SHOW is a state of its own instead of a cancelled booking.
export const OCCUPYING_EXECUTION: ExecutionStatusValue[] = ['BOOKED', 'CHECKED_IN', 'CONTENT_SUBMITTED', 'CONTENT_APPROVED'];

export function assertAgreementTransition(from: AgreementStatusValue, to: AgreementStatusValue) {
  if (!AGREEMENT_TRANSITIONS[from]?.includes(to)) {
    throw new ConflictException(`Invitation agreement cannot move from ${from} to ${to}`);
  }
}

export function assertExecutionTransition(from: ExecutionStatusValue, to: ExecutionStatusValue) {
  if (!EXECUTION_TRANSITIONS[from]?.includes(to)) {
    throw new ConflictException(`Invitation execution cannot move from ${from} to ${to}`);
  }
}

// `INVITATION_TRANSITIONS` used to live here: a ladder from PENDING through CHECKED_IN and PUBLISHED to
// COMPLETED that read like the fulfilment path. Nothing called it. The invitation's status is the
// AGREEMENT axis (above), and delivery is the execution axis, so the ladder was a second, unwired truth
// about one column. It is gone rather than left for the next reader to mistake for a rule.
