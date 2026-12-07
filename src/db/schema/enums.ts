import { pgEnum } from 'drizzle-orm/pg-core';

export const userRole = pgEnum('user_role', ['ORG_OWNER', 'BRAND_MANAGER', 'BRANCH_STAFF', 'INFLUENCER', 'PLATFORM_ADMIN']);
export const platformKey = pgEnum('platform_key', ['INSTAGRAM', 'TIKTOK', 'SNAPCHAT', 'YOUTUBE', 'X', 'FACEBOOK']);
export const campaignStatus = pgEnum('campaign_status', ['DRAFT', 'ACTIVE', 'PAUSED', 'COMPLETED', 'CANCELED']);
export const invitationStatus = pgEnum('invitation_status', [
  'PENDING', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'VISIT_BOOKED', 'CHECKED_IN', 'CONTENT_SUBMITTED', 'COMPLETED', 'CANCELED',
]);
export const coverageStatus = pgEnum('coverage_status', ['PENDING', 'APPROVED', 'REVISION_REQUESTED', 'REJECTED']);
export const licenseStatus = pgEnum('license_status', ['NONE', 'PENDING', 'VERIFIED', 'REJECTED', 'EXPIRED']);
