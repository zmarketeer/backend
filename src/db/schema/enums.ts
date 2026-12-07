import { pgEnum } from 'drizzle-orm/pg-core';

export const userRole = pgEnum('user_role', ['ORG_OWNER', 'BRAND_MANAGER', 'BRANCH_STAFF', 'INFLUENCER', 'PLATFORM_ADMIN']);
export const platformKey = pgEnum('platform_key', ['INSTAGRAM', 'TIKTOK', 'SNAPCHAT', 'YOUTUBE', 'X', 'FACEBOOK']);
// A campaign waits for approval after the brand submits it, then for the transfer that pays for it.
export const campaignStatus = pgEnum('campaign_status', [
  'DRAFT', 'AWAITING_APPROVAL', 'AWAITING_PAYMENT', 'ACTIVE', 'PAUSED', 'COMPLETED', 'CANCELED',
]);
// Participation runs PENDING to ACCEPTED to PRICED to PUBLISHED; the visit is derived from
// visitAt and checkedInAt, so the two axes never have to share one field.
export const invitationStatus = pgEnum('invitation_status', [
  'PENDING', 'ACCEPTED', 'PRICED', 'DECLINED', 'EXPIRED', 'VISIT_BOOKED', 'CHECKED_IN', 'CONTENT_SUBMITTED', 'PUBLISHED', 'COMPLETED', 'CANCELED',
]);
export const coverageStatus = pgEnum('coverage_status', ['PENDING', 'APPROVED', 'REVISION_REQUESTED', 'REJECTED']);
export const licenseStatus = pgEnum('license_status', ['NONE', 'PENDING', 'VERIFIED', 'REJECTED', 'EXPIRED']);
export const paymentStatus = pgEnum('payment_status', ['SUBMITTED', 'APPROVED', 'REJECTED']);
