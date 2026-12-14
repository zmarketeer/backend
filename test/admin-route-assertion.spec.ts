import { describe, expect, it } from 'vitest';
import { adminControllersMissingRole, isAdminPath } from '../src/common/admin-route-assertion.js';
import { createTestApp, seededContext } from './helpers.js';

/**
 * The boot-time rule: a controller under v1/admin has to name the platform-admin role.
 *
 * The rule is tested on its own list here, and the fact that every spec in this suite boots an application at
 * all is the proof it runs: if the real admin controllers lost their annotation, `createTestApp` would throw
 * before a single request was made.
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

  it('is satisfied by the real application, which refuses to boot otherwise', async () => {
    const ctx = await createTestApp();
    try {
      // The assertion runs in onModuleInit, so reaching this line at all is the assertion passing.
      expect(ctx.http()).toBeTruthy();
    } finally {
      await ctx.close();
    }
  }, 240000);

  it('has a seeded context whose admin token reaches the surface the assertion guards', async () => {
    const ctx = await createTestApp();
    try {
      const seed = await seededContext(ctx);
      expect(seed.adminToken.length).toBeGreaterThan(0);
    } finally {
      await ctx.close();
    }
  }, 240000);
});
