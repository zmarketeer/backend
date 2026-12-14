export type Role = 'ORG_OWNER' | 'BRAND_MANAGER' | 'BRANCH_STAFF' | 'INFLUENCER' | 'PLATFORM_ADMIN';

export interface AuthUser {
  id: string;
  role: Role;
  /**
   * The brand the token was issued for, when it was issued for one. Absent on a session that belongs
   * to no brand (an influencer, a platform admin) and on a person in more than one brand who has not
   * switched yet: a claim that is not there is a session with no brand, never a brand that failed to
   * load, and the difference decides whether a header may choose one.
   */
  brandId?: string;
  /** The branch, for a branch staff member whose session is scoped to one. */
  branchId?: string;
}

export interface BrandContext {
  brandId: string;
  role: Role;
  /** Empty means all branches of the brand. */
  branchIds: string[];
}
