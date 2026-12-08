import { ConflictException } from '@nestjs/common';

export type CampaignStatusValue =
  | 'DRAFT'
  | 'AWAITING_APPROVAL'
  | 'AWAITING_PAYMENT'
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
  DRAFT: ['AWAITING_APPROVAL', 'CANCELED'],
  // Approval is the brand's decision over submitted requests; payment is what follows it.
  AWAITING_APPROVAL: ['AWAITING_PAYMENT', 'DRAFT', 'CANCELED'],
  // An admin approving the receipt is the only way a paid campaign goes live.
  AWAITING_PAYMENT: ['ACTIVE', 'DRAFT', 'CANCELED'],
  ACTIVE: ['PAUSED', 'COMPLETED', 'CANCELED'],
  PAUSED: ['ACTIVE', 'CANCELED'],
  COMPLETED: [],
  CANCELED: [],
};

export const INVITATION_TRANSITIONS: Record<InvitationStatusValue, InvitationStatusValue[]> = {
  PENDING: ['ACCEPTED', 'DECLINED', 'EXPIRED', 'CANCELED'],
  ACCEPTED: ['PRICED', 'VISIT_BOOKED', 'CANCELED'],
  PRICED: ['VISIT_BOOKED', 'CANCELED'],
  VISIT_BOOKED: ['CHECKED_IN', 'CANCELED'],
  CHECKED_IN: ['CONTENT_SUBMITTED'],
  // Content review is a real step: the brand approves what was submitted, then it is published.
  CONTENT_SUBMITTED: ['PUBLISHED'],
  PUBLISHED: ['COMPLETED'],
  COMPLETED: [],
  DECLINED: [],
  EXPIRED: [],
  CANCELED: [],
};

export function assertCampaignTransition(from: CampaignStatusValue, to: CampaignStatusValue) {
  if (!CAMPAIGN_TRANSITIONS[from]?.includes(to)) {
    throw new ConflictException(`Campaign cannot move from ${from} to ${to}`);
  }
}

export function assertInvitationTransition(from: InvitationStatusValue, to: InvitationStatusValue) {
  if (!INVITATION_TRANSITIONS[from]?.includes(to)) {
    throw new ConflictException(`Invitation cannot move from ${from} to ${to}`);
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
