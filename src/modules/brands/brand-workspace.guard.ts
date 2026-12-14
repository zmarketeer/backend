import { BadRequestException, CanActivate, ExecutionContext, ForbiddenException, Inject, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { and, eq, inArray } from 'drizzle-orm';
import type { BrandContext, Role } from '../../common/auth.types.js';
import { DB, schema, type Db } from '../../db/db.js';

export const ROLES_KEY = 'roles';
/** Restrict a brand-scoped route to the listed roles. Without it, any member role passes except BRANCH_STAFF. */
export const BrandRoles = (...roles: Role[]) => SetMetadata(ROLES_KEY, roles);
export const BRANCH_STAFF_OK = 'branchStaffOk';
/** Mark a route (e.g. /checkin) as reachable by BRANCH_STAFF. */
export const AllowBranchStaff = () => SetMetadata(BRANCH_STAFF_OK, true);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Resolves X-Brand-Id against the caller's brand membership and enforces role rules. */
@Injectable()
export class BrandWorkspaceGuard implements CanActivate {
  constructor(@Inject(DB) private readonly db: Db, private readonly reflector: Reflector) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest();
    const user = req.user as { id: string; role: Role; brandId?: string } | undefined;
    if (!user) throw new ForbiddenException();
    const brandId = req.headers['x-brand-id'];
    if (typeof brandId !== 'string' || !UUID.test(brandId)) throw new BadRequestException('X-Brand-Id header is required');
    // A session signed in to one brand cannot act in another by changing a header: the header is a
    // restatement of the claim, not a second source of truth. A session with no claim (a person in
    // two brands who has not switched, or a token minted before the claim existed) still resolves
    // through membership below, which is where that decision has always lived.
    if (user.brandId && user.brandId !== brandId) {
      throw new ForbiddenException('This session is scoped to another brand');
    }

    const [member] = await this.db
      .select()
      .from(schema.brandMembers)
      .where(and(eq(schema.brandMembers.userId, user.id), eq(schema.brandMembers.brandId, brandId)));
    if (!member) throw new ForbiddenException('Not a member of this brand');

    const allowed = this.reflector.getAllAndOverride<Role[] | undefined>(ROLES_KEY, [ctx.getHandler(), ctx.getClass()]);
    const staffOk = this.reflector.getAllAndOverride<boolean>(BRANCH_STAFF_OK, [ctx.getHandler(), ctx.getClass()]);
    if (member.role === 'BRANCH_STAFF' && !staffOk) throw new ForbiddenException('Branch staff can only use check-in');
    if (allowed && !allowed.includes(member.role)) throw new ForbiddenException('Insufficient role');

    const rows = await this.db
      .select({ branchId: schema.brandMemberBranches.branchId })
      .from(schema.brandMemberBranches)
      .where(eq(schema.brandMemberBranches.memberId, member.id));
    const branchIds = rows.map((r) => r.branchId);
    // Branch staff must be scoped to at least one branch.
    if (member.role === 'BRANCH_STAFF' && branchIds.length === 0) throw new ForbiddenException('No branch assigned');

    req.brand = { brandId, role: member.role, branchIds } satisfies BrandContext;
    return true;
  }
}
void inArray;
