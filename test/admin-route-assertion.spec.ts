import { describe, expect, it } from 'vitest';
import { adminControllersMissingRole, isAdminPath } from '../src/common/admin-route-assertion.js';

/**
 * The boot-time rule: a controller under v1/admin has to name the platform-admin role.
 *
 * The rule is tested on its own list here; every HTTP spec in the suite boots the real application
 * and therefore already fails if a real admin controller loses its annotation.
 */
describe('the admin surface assertion', () => {
  it('recognises the admin prefix and nothing that merely starts with the same letters', () => {
    expect(isAdminPath('v1/admin')).toBe(true);
    expect(isAdminPath('/v1/admin/payments')).toBe(true);
    expect(isAdminPath('v1/administrators')).toBe(false);
    expect(isAdminPath('v1/brand/admin')).toBe(false);
  });

  it('names an admin controller that declares no role', () => {
    const missing = adminControllersMissingRole([
      { name: 'ForgottenController', paths: ['v1/admin/things'], roles: undefined },
      { name: 'WrongRoleController', paths: ['v1/admin/other'], roles: ['BRAND_OWNER'] },
      { name: 'GuardedController', paths: ['v1/admin/fine'], roles: ['PLATFORM_ADMIN'] },
      { name: 'BrandController', paths: ['v1/brand/things'], roles: undefined },
    ]);
    expect(missing).toEqual(['ForgottenController (v1/admin/things)', 'WrongRoleController (v1/admin/other)']);
  });
});
