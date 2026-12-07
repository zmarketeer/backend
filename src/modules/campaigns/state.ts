import { ConflictException } from '@nestjs/common';

export type CampaignStatusValue = 'DRAFT' | 'ACTIVE' | 'PAUSED' | 'COMPLETED' | 'CANCELED';
export type InvitationStatusValue =
  | 'PENDING'
  | 'ACCEPTED'
  | 'DECLINED'
  | 'EXPIRED'
  | 'VISIT_BOOKED'
  | 'CHECKED_IN'
  | 'CONTENT_SUBMITTED'
  | 'COMPLETED'
  | 'CANCELED';

export const CAMPAIGN_TRANSITIONS: Record<CampaignStatusValue, CampaignStatusValue[]> = {
  DRAFT: ['ACTIVE', 'CANCELED'],
  ACTIVE: ['PAUSED', 'COMPLETED', 'CANCELED'],
  PAUSED: ['ACTIVE', 'CANCELED'],
  COMPLETED: [],
  CANCELED: [],
};

export const INVITATION_TRANSITIONS: Record<InvitationStatusValue, InvitationStatusValue[]> = {
  PENDING: ['ACCEPTED', 'DECLINED', 'EXPIRED', 'CANCELED'],
  ACCEPTED: ['VISIT_BOOKED', 'CANCELED'],
  VISIT_BOOKED: ['CHECKED_IN', 'CANCELED'],
  CHECKED_IN: ['CONTENT_SUBMITTED'],
  CONTENT_SUBMITTED: ['COMPLETED'],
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
