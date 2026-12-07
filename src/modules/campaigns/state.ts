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
