/**
 * The named things a person may do, and nothing about who they are.
 *
 * A role says which side of the platform someone is on. A permission says what they may reach inside it, and it
 * is granted per person because the thing it protects is other people's data rather than a screen. Every code
 * lives here so a grant, a guard and a screen all speak the same word: a string typed in two places is a typo
 * waiting to become a silent hole.
 */
export const PERMISSIONS = {
  /** Read the platform's WhatsApp conversations: every message that crossed the line, both directions. */
  CONVERSATIONS_READ: 'conversations.read',
  /**
   * Answer a conversation on the platform's WhatsApp line, as the platform.
   *
   * A separate permission from reading, and deliberately so: reading other people's messages is a reason
   * to be careful, and writing as the platform into someone's phone is a different act with a different
   * consequence. A person trusted with the first is not automatically trusted with the second, and the
   * permission is the only place that distinction can live.
   */
  CONVERSATIONS_WRITE: 'conversations.write',

  /** Read the brand dashboard: the counts, the reach, the engagement and the series behind them. */
  DASHBOARD_VIEW: 'dashboard.view',
  /**
   * Read campaigns. The same act as `dashboard.view` at a different breadth: this one is a list and a detail, that one
   * is the numbers above it. What makes either safe for a branch is the scope, not the code - see `SCOPE`.
   */
  CAMPAIGNS_VIEW: 'campaigns.view',
  /** Create, edit and move a campaign: its status, its invitations, its budget. */
  CAMPAIGNS_MANAGE: 'campaigns.manage',
  /** Read branches and their hours. */
  BRANCHES_VIEW: 'branches.view',
  /** Create, edit and delete a branch. */
  BRANCHES_MANAGE: 'branches.manage',
  /**
   * Record a visit: check-in, coupon redemption, working hours and visit windows. The four routes branch staff
   * already reach by role, named here so a grant can carry them without a second role to keep in step.
   */
  CHECKIN_RECORD: 'checkin.record',
  /** Members, invitations to the team, and the roster. */
  TEAM_MANAGE: 'team.manage',
  /**
   * Read money: the wallet, billing, top-ups and settlements.
   *
   * A separate family from the campaign codes on purpose, because that is what the role split already says: a finance
   * manager owns the money and does not edit campaigns, and a marketing manager edits campaigns and does not move
   * money. Naming it here makes the distinction grantable per person instead of only per role.
   */
  BILLING_VIEW: 'billing.view',
  /** Move money: approve a top-up, fund a campaign, record a settlement. */
  BILLING_MANAGE: 'billing.manage',
} as const;

/**
 * How far a permission reaches, which is the half that makes the view codes safe.
 *
 * A branch-scoped grant reads its own branch and nothing else; a brand-scoped grant reads the brand. The two view
 * codes above mean "read this" and this says "how much of it", because a branch staff member holding `campaigns.view`
 * over the whole brand is the defect, not the permission.
 */
export type PermissionScope = 'BRAND' | 'BRANCH';

export const PERMISSION_SCOPE: Record<Permission, PermissionScope> = {
  [PERMISSIONS.CONVERSATIONS_READ]: 'BRAND',
  [PERMISSIONS.CONVERSATIONS_WRITE]: 'BRAND',
  [PERMISSIONS.DASHBOARD_VIEW]: 'BRANCH',
  [PERMISSIONS.CAMPAIGNS_VIEW]: 'BRANCH',
  [PERMISSIONS.CAMPAIGNS_MANAGE]: 'BRAND',
  [PERMISSIONS.BRANCHES_VIEW]: 'BRANCH',
  [PERMISSIONS.BRANCHES_MANAGE]: 'BRAND',
  [PERMISSIONS.CHECKIN_RECORD]: 'BRANCH',
  [PERMISSIONS.TEAM_MANAGE]: 'BRAND',
  [PERMISSIONS.BILLING_VIEW]: 'BRAND',
  [PERMISSIONS.BILLING_MANAGE]: 'BRAND',
};

export type Permission = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

/** Every permission that exists, for a screen that lists them and a test that refuses an invented one. */
export const ALL_PERMISSIONS: Permission[] = Object.values(PERMISSIONS);

/**
 * What a branch-staff account may do on the day it is created.
 *
 * Measured on the live portal: a branch-staff account held `[]`, so she kept a two-entry rail and every screen
 * behind it answered 403. The four codes a branch needs are exactly the BRANCH-scoped ones, so the list is derived
 * from `PERMISSION_SCOPE` rather than typed out: a permission added later with BRANCH scope reaches branch staff
 * when it is added, and a BRAND-scoped one never does. A code that a branch must not have cannot slip in by being
 * appended to a list somebody forgot to read.
 */
export const BRANCH_STAFF_PERMISSIONS: Permission[] = ALL_PERMISSIONS.filter((code) => PERMISSION_SCOPE[code] === 'BRANCH');

/**
 * The permissions an account of this role starts with, and only this role.
 *
 * A role is which side of the platform somebody is on; a permission is what they may reach inside it. Every other
 * role starts with none, exactly as before - a change here is a change to what a new account can do, so it is one
 * function with one branch and a test that pins both halves.
 */
export function defaultPermissionsFor(role: string): Permission[] {
  return role === 'BRANCH_STAFF' ? [...BRANCH_STAFF_PERMISSIONS] : [];
}
