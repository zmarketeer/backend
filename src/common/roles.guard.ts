import { CanActivate, ExecutionContext, ForbiddenException, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Role } from './auth.types.js';

export const ROLES_META = 'globalRoles';
/** Restrict a route to these platform-wide roles (checked after JwtAuthGuard). */
export const Roles = (...roles: Role[]) => SetMetadata(ROLES_META, roles);

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    const roles = this.reflector.getAllAndOverride<Role[] | undefined>(ROLES_META, [ctx.getHandler(), ctx.getClass()]);
    if (!roles?.length) return true;
    const user = ctx.switchToHttp().getRequest().user as { role?: Role } | undefined;
    if (!user?.role || !roles.includes(user.role)) throw new ForbiddenException('Insufficient role');
    return true;
  }
}
