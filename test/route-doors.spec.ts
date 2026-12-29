import { Reflector } from '@nestjs/core';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSeededTestApp, type TestCtx } from './helpers.js';
import { ROLES_META } from '../src/common/roles.guard.js';
import { ROLES_KEY } from '../src/modules/brands/brand-workspace.guard.js';

/**
 * The building, not the corridor.
 *
 * `test/brand-permission-doors.spec.ts` walks every controller mounted under `v1/brand` and refuses a route that
 * names neither a role nor a code. That is the corridor the console's brand screens live in, and it caught three
 * routes with no door. It says nothing about the other thirty-odd mounts, and the class of bug it was written for -
 * a route that reaches data because nobody declared who may call it - does not stop at a path prefix.
 *
 * So this walks every controller in the running application and requires each one to be one of:
 *
 *   - under `v1/brand`, where the other spec holds the door rule;
 *   - naming a role on the handler or its class (`@Roles`), which is what the influencer and admin surfaces do;
 *   - on the list below, with a reason written next to it, for the routes that cannot name a role because they are
 *     how a caller gets one, or because they are public by design.
 *
 * A new controller outside `v1/brand` that names no role and is not on the list fails here, whether or not anyone
 * remembered to write a test for it. That is the difference between checking one corridor and checking the building.
 */

/**
 * Routes that are open on purpose. Every entry is a mount prefix and the reason it carries no role.
 *
 * A stale entry fails too - a mount that no longer exists cannot be quietly kept as a hole in the rule.
 */
const OPEN_ON_PURPOSE = new Map<string, string>([
  ['v1/auth', 'sign-in and refresh: the route that hands out a role cannot require one'],
  ['v1/auth/invites', 'accepting an invitation, before the invitee has any account'],
  ['v1/me', 'the caller’s own brands, scoped by the session, never by a request parameter'],
  ['v1/notifications', 'the caller’s own notifications behind JwtAuthGuard'],
  ['v1/devices', 'the caller’s own push tokens behind JwtAuthGuard'],
  ['v1/realtime', 'a socket token for the channels the caller may read, behind RealtimeViewerGuard'],
  ['v1/track', 'the public tracking pixel: a link in a browser with no session'],
  ['v1/public', 'public reference data (countries, taxonomies)'],
  ['v1/public/content', 'published CMS content'],
  ['health', 'the deploy probe; a health check behind a door is not a health check'],
]);

const METHOD_NAMES: Record<number, string> = { 0: 'GET', 1: 'POST', 2: 'PUT', 3: 'DELETE', 4: 'PATCH', 5: 'ALL', 6: 'OPTIONS', 7: 'HEAD', 8: 'SEARCH' };

interface Walked {
  mount: string;
  handlers: { name: string; namesRole: boolean }[];
}

let ctx: TestCtx;

beforeAll(async () => {
  ctx = (await createSeededTestApp()).ctx;
}, 240_000);

afterAll(async () => {
  await ctx.close();
});

function walk(): Walked[] {
  const reflector = ctx.app.get(Reflector);
  const modules = (ctx.app as any).container.getModules();
  const controllers: Walked[] = [];
  for (const mod of modules.values()) {
    for (const wrapper of (mod as any).controllers.values()) {
      const cls = (wrapper as any).metatype;
      if (!cls) continue;
      const base = Reflect.getMetadata(PATH_METADATA, cls) as string | undefined;
      if (!base) continue;
      const mount = base.replace(/^\/+|\/+$/g, '');
      const handlers: Walked['handlers'] = [];
      for (const key of Object.getOwnPropertyNames(cls.prototype)) {
        if (key === 'constructor') continue;
        const handler = cls.prototype[key];
        if (typeof handler !== 'function') continue;
        const path = Reflect.getMetadata(PATH_METADATA, handler) as string | undefined;
        if (path === undefined) continue;
        const verb = Reflect.getMetadata(METHOD_METADATA, handler);
        // A door can be either decorator: `@Roles` (globalRoles) is the platform-wide one, `@BrandRoles` (roles)
        // the brand-scoped one. Reading only one of them would report every route of the other kind as doorless.
        const roles = reflector.getAllAndOverride<string[] | undefined>(ROLES_META, [handler, cls]);
        const brandRoles = reflector.getAllAndOverride<string[] | undefined>(ROLES_KEY, [handler, cls]);
        const namesRole = Boolean(roles?.length || brandRoles?.length);
        const full = `/${mount}/${path ?? ''}`.replace(/\/+$/, '');
        handlers.push({ name: `${METHOD_NAMES[verb] ?? verb} ${full || `/${mount}`}`, namesRole });
      }
      controllers.push({ mount, handlers });
    }
  }
  return controllers;
}

describe('every route in the application names a role, or is open on purpose', () => {
  it('leaves no controller outside v1/brand without a role and without a written reason', () => {
    const controllers = walk();
    const handlers = controllers.reduce((total, controller) => total + controller.handlers.length, 0);

    // A sweep that walked nothing passes and reads like a clean building.
    expect(controllers.length, 'controllers walked').toBeGreaterThan(35);
    expect(handlers, 'handlers walked').toBeGreaterThan(150);

    const doorless: string[] = [];
    for (const controller of controllers) {
      if (controller.mount.startsWith('v1/brand')) continue; // the brand sweep holds this corridor
      if (controller.handlers.every((handler) => handler.namesRole)) continue;
      if (OPEN_ON_PURPOSE.has(controller.mount)) continue;
      doorless.push(...controller.handlers.filter((handler) => !handler.namesRole).map((handler) => handler.name));
    }
    expect(doorless, 'a route outside v1/brand that names no role and has no written reason').toEqual([]);
  });

  it('keeps the list of open-on-purpose routes honest: every entry is still a mount', () => {
    const mounts = new Set(walk().map((controller) => controller.mount));
    const stale = [...OPEN_ON_PURPOSE.keys()].filter((mount) => !mounts.has(mount));
    expect(stale, 'an open-on-purpose entry whose mount no longer exists hides a future route under the same name').toEqual([]);
  });

  it('names a role on the admin and influencer surfaces rather than relying on the list', () => {
    // The two surfaces that reach other people's data are gated by @Roles at the class level, and the list above
    // must not be the thing that keeps them shut.
    const controllers = walk();
    for (const mount of ['v1/admin', 'v1/influencer']) {
      // Several controllers share `v1/admin`, and the influencer surface is split across `v1/influencer` and its
      // children, so this matches by prefix rather than taking the last controller seen under one exact path.
      const mounted = controllers.filter((controller) => controller.mount === mount || controller.mount.startsWith(`${mount}/`));
      expect(mounted.length, `${mount} is mounted`).toBeGreaterThan(0);
      const doorless = mounted.flatMap((controller) => controller.handlers.filter((handler) => !handler.namesRole).map((handler) => handler.name));
      expect(doorless, `${mount} names a role on every handler`).toEqual([]);
      expect(OPEN_ON_PURPOSE.has(mount), `${mount} must not be on the open-on-purpose list`).toBe(false);
    }
  });
});
