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
    // The brand comes from the session. The header is optional and only ever a restatement of it: a
    // client that has not been changed yet can keep sending it, and one that has stopped sends nothing.
    const header = req.headers['x-brand-id'];
    if (header !== undefined && (typeof header !== 'string' || !UUID.test(header))) {
      throw new BadRequestException('X-Brand-Id header is not a brand id');
    }
    // A session signed in to one brand cannot act in another by changing a header: the header
    // restates the claim, it does not overrule it.
    if (user.brandId && header && user.brandId !== header) {
      throw new ForbiddenException('This session is scoped to another brand');
    }
    let brandId = user.brandId ?? (header as string | undefined);
    if (!brandId) {
      // No claim and no header: the person's only brand is the answer, and a person in more than one
      // has to say which - guessing would put their request in a brand they did not choose.
      const memberships = await this.db
        .select({ brandId: schema.brandMembers.brandId })
        .from(schema.brandMembers)
        .where(eq(schema.brandMembers.userId, user.id));
      if (memberships.length === 1) brandId = memberships[0].brandId;
      else {
        throw new BadRequestException(
          memberships.length === 0 ? 'This account belongs to no brand' : 'This session is signed in to more than one brand; choose one first',
        );
      }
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
