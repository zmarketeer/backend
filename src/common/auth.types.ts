export type Role = 'ORG_OWNER' | 'BRAND_MANAGER' | 'BRANCH_STAFF' | 'INFLUENCER' | 'PLATFORM_ADMIN';

export interface AuthUser {
  id: string;
  role: Role;
}

export interface BrandContext {
  brandId: string;
  role: Role;
  /** Empty means all branches of the brand. */
  branchIds: string[];
}
