import { describe, expect, it } from 'vitest';
import {
  ALL_PERMISSIONS,
  BRANCH_STAFF_PERMISSIONS,
  PERMISSIONS,
  PERMISSION_SCOPE,
  defaultPermissionsFor,
} from '../src/common/permissions.js';

/**
 * What a new account may do on its first minute, and the promise that nothing else moved.
 *
 * Measured on the live portal: a branch-staff account holds `[]`, so even with the routes open to a code she keeps
 * a two-entry rail and every screen behind it answers 403. The role says she is on the branch side; nothing said
 * what she may do there.
 *
 * The default is derived from `PERMISSION_SCOPE` rather than typed out, so a BRANCH-scoped permission added later
 * reaches branch staff when it is added and a BRAND-scoped one never does. The first case pins today's answer so
 * that derivation cannot quietly change it, and the second pins the half that matters more: every other role still
 * starts with nothing.
 */
describe('the permissions a new account starts with', () => {
  it('gives branch staff the four branch-scoped codes, and nothing else', () => {
    expect([...BRANCH_STAFF_PERMISSIONS].sort()).toEqual(
      [PERMISSIONS.DASHBOARD_VIEW, PERMISSIONS.CAMPAIGNS_VIEW, PERMISSIONS.BRANCHES_VIEW, PERMISSIONS.CHECKIN_RECORD].sort(),
    );
    // The derivation is the reason the list is right; assert it rather than trusting it.
    expect(BRANCH_STAFF_PERMISSIONS.every((code) => PERMISSION_SCOPE[code] === 'BRANCH')).toBe(true);
    expect(BRANCH_STAFF_PERMISSIONS.length).toBe(ALL_PERMISSIONS.filter((code) => PERMISSION_SCOPE[code] === 'BRANCH').length);
  });

  it('leaves every other role exactly as it was: no codes at all', () => {
    for (const role of ['PLATFORM_ADMIN', 'ORG_OWNER', 'BRAND_MANAGER', 'MARKETING_MANAGER', 'FINANCE_MANAGER', 'INFLUENCER', '', 'BRANCH_STAFF ']) {
      expect(defaultPermissionsFor(role), `${role} must start with nothing`).toEqual([]);
    }
    // And branch staff get a copy, not the shared array: a caller that sorts or pushes must not edit the default.
    const mine = defaultPermissionsFor('BRANCH_STAFF');
    mine.push(PERMISSIONS.TEAM_MANAGE);
    expect(BRANCH_STAFF_PERMISSIONS).not.toContain(PERMISSIONS.TEAM_MANAGE);
  });
});
