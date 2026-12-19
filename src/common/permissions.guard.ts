import { CanActivate, ExecutionContext, ForbiddenException, Inject, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { eq } from 'drizzle-orm';
import { DB, schema, type Db } from '../db/db.js';
import type { Permission } from './permissions.js';

export const PERMISSIONS_META = 'requiredPermissions';

/** Restrict a route to people holding every one of these permissions. */
export const RequiresPermission = (...permissions: Permission[]) => SetMetadata(PERMISSIONS_META, permissions);

/**
 * Refuses a route to anyone who does not hold the permission it names.
 *
 * The row is read on every request rather than carried in the token: a grant that was taken away has to stop
 * working now, not when the person next signs in. That is one small query on the routes that ask for it, which
 * are the ones reading other people's conversations - the right place to spend a query.
 *
 * The refusal is a 403 with a code and the permission it wanted, because a screen that hides a button and a
 * route that refuses are different things, and only one of them is a guarantee.
 */
@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(DB) private readonly db: Db,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const required = this.reflector.getAllAndOverride<Permission[] | undefined>(PERMISSIONS_META, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    if (!required?.length) return true;
    // The jwt guard puts `{ id, role, brandId, branchId }` on the request; `sub` is the raw claim, kept as a
    // fallback so a route guarded before that shape existed still resolves.
    const user = ctx.switchToHttp().getRequest().user as { id?: string; sub?: string } | undefined;
    const userId = user?.id ?? user?.sub;
    if (!userId) throw new ForbiddenException({ code: 'PERMISSION_REQUIRED', message: 'This route needs a signed-in account' });
    const [row] = await this.db
      .select({ permissions: schema.users.permissions })
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    const held = new Set(row?.permissions ?? []);
    const missing = required.filter((permission) => !held.has(permission));
    if (missing.length > 0) {
      throw new ForbiddenException({
        code: 'PERMISSION_REQUIRED',
        message: `This route needs the ${missing.join(', ')} permission`,
        permission: missing[0],
      });
    }
    return true;
  }
}
