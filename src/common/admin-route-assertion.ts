import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import { ModulesContainer, Reflector } from '@nestjs/core';
import { ROLES_META } from './roles.guard.js';

/**
 * The rule this enforces, in one sentence: a controller mounted under v1/admin must name the platform-admin
 * role, or the process does not start.
 *
 * RolesGuard allows any route that carries no role metadata (roles.guard.ts:17), which is the right default for
 * the rest of the API and the wrong one for the admin surface: a new admin controller that forgot its annotation
 * would be reachable by any valid token of any role, and nothing would say so. This turns that from a habit into
 * a guarantee, and it is checked at boot rather than in a test, so a deploy cannot serve the gap even once.
 *
 * Class-level metadata is required rather than accepted per handler: one place per controller is the shape every
 * admin controller already has, and a handler-by-handler exception is how a controller ends up half guarded.
 */

export interface ControllerGuardFacts {
  name: string;
  /** The paths the controller is mounted on, as @Controller() declares them. */
  paths: string[];
  /** The platform-wide roles the class declares, if any. */
  roles: string[] | undefined;
}

export const ADMIN_PREFIX = 'v1/admin';

const normalise = (path: string) => path.replace(/^\/+|\/+$/g, '');

/** Whether a controller sits on the admin surface: `v1/admin` itself or anything beneath it. */
export function isAdminPath(path: string): boolean {
  const clean = normalise(path);
  return clean === ADMIN_PREFIX || clean.startsWith(`${ADMIN_PREFIX}/`);
}

/**
 * The admin controllers that would be reachable without the platform-admin role. Exported so the rule can be
 * tested on its own, without booting an application to prove a list is empty.
 */
export function adminControllersMissingRole(controllers: ControllerGuardFacts[]): string[] {
  return controllers
    .filter((controller) => controller.paths.some(isAdminPath))
    .filter((controller) => !controller.roles?.includes('PLATFORM_ADMIN'))
    .map((controller) => `${controller.name} (${controller.paths.join(', ')})`);
}

@Injectable()
export class AdminRouteAssertion implements OnModuleInit {
  private readonly logger = new Logger('AdminRouteAssertion');

  constructor(
    private readonly modules: ModulesContainer,
    private readonly reflector: Reflector,
  ) {}

  onModuleInit() {
    const facts: ControllerGuardFacts[] = [];
    for (const module of this.modules.values()) {
      for (const wrapper of module.controllers.values()) {
        const metatype = wrapper.metatype as (new (...args: any[]) => unknown) | undefined;
        if (!metatype) continue;
        const declared = Reflect.getMetadata(PATH_METADATA, metatype);
        const paths = (Array.isArray(declared) ? declared : [declared]).filter((path): path is string => typeof path === 'string');
        facts.push({
          name: metatype.name,
          paths,
          roles: this.reflector.get<string[] | undefined>(ROLES_META, metatype),
        });
      }
    }
    const missing = adminControllersMissingRole(facts);
    if (missing.length > 0) {
      // Loud, and fatal: a process that serves admin data to a brand token is worse than a process that is down.
      throw new Error(`Admin controllers without the PLATFORM_ADMIN role: ${missing.join('; ')}`);
    }
    this.logger.log(`Admin surface checked: every controller under ${ADMIN_PREFIX} names PLATFORM_ADMIN`);
  }
}
