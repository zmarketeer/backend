import { describe, expect, it } from 'vitest';
import { ALL_PERMISSIONS, PERMISSIONS, PERMISSION_SCOPE, type Permission } from '../src/common/permissions.js';

/**
 * The vocabulary a grant speaks.
 *
 * Nine codes for the brand surface plus the two the WhatsApp line already had, and a scope for every one of them.
 * The scope is the half that makes the view codes safe: `campaigns.view` says what a person may read and `BRANCH` says
 * how much of it, and a branch staff member holding the code brand-wide is the defect rather than the permission.
 */
describe('the permission vocabulary', () => {
  it('has the nine codes the brand surface needs, spelled once', () => {
    expect(PERMISSIONS.DASHBOARD_VIEW).toBe('dashboard.view');
    expect(PERMISSIONS.CAMPAIGNS_VIEW).toBe('campaigns.view');
    expect(PERMISSIONS.CAMPAIGNS_MANAGE).toBe('campaigns.manage');
    expect(PERMISSIONS.BRANCHES_VIEW).toBe('branches.view');
    expect(PERMISSIONS.BRANCHES_MANAGE).toBe('branches.manage');
    expect(PERMISSIONS.CHECKIN_RECORD).toBe('checkin.record');
    expect(PERMISSIONS.TEAM_MANAGE).toBe('team.manage');
    expect(PERMISSIONS.BILLING_VIEW).toBe('billing.view');
    expect(PERMISSIONS.BILLING_MANAGE).toBe('billing.manage');
  });

  it('keeps the money family separate from the campaign family', () => {
    // A finance grant must be possible without handing over campaign editing, and the reverse.
    expect(PERMISSIONS.BILLING_MANAGE).not.toBe(PERMISSIONS.CAMPAIGNS_MANAGE);
    expect(PERMISSIONS.BILLING_VIEW).not.toBe(PERMISSIONS.CAMPAIGNS_VIEW);
  });

  it('names a scope for every code, and never leaves one unscoped', () => {
    for (const permission of ALL_PERMISSIONS) {
      expect(PERMISSION_SCOPE[permission], `${permission} has no scope`).toMatch(/^(BRAND|BRANCH)$/);
    }
    // The three read acts that are the same act at different breadths are the branch-scoped ones.
    for (const permission of [PERMISSIONS.DASHBOARD_VIEW, PERMISSIONS.CAMPAIGNS_VIEW, PERMISSIONS.BRANCHES_VIEW, PERMISSIONS.CHECKIN_RECORD]) {
      expect(PERMISSION_SCOPE[permission]).toBe('BRANCH');
    }
    // Writing the brand's structure or its money is not a branch act.
    for (const permission of [PERMISSIONS.CAMPAIGNS_MANAGE, PERMISSIONS.BRANCHES_MANAGE, PERMISSIONS.TEAM_MANAGE, PERMISSIONS.BILLING_MANAGE]) {
      expect(PERMISSION_SCOPE[permission]).toBe('BRAND');
    }
  });

  it('lists every code once, so a screen and a test cannot disagree about what exists', () => {
    expect(new Set(ALL_PERMISSIONS).size).toBe(ALL_PERMISSIONS.length);
    expect(ALL_PERMISSIONS.length).toBe(Object.keys(PERMISSIONS).length);
    const scopes = Object.keys(PERMISSION_SCOPE) as Permission[];
    expect(new Set(scopes).size).toBe(ALL_PERMISSIONS.length);
  });
});
