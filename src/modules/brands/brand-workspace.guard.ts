import { BadRequestException, CanActivate, ExecutionContext, ForbiddenException, Inject, Injectable, Logger, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { and, eq } from 'drizzle-orm';
import type { BrandContext, Role } from '../../common/auth.types.js';
import { DB, schema, type Db } from '../../db/db.js';

export const ROLES_KEY = 'roles';
/** Restrict a brand-scoped route to the listed roles. Without it, any member role passes except BRANCH_STAFF. */
export const BrandRoles = (...roles: Role[]) => SetMetadata(ROLES_KEY, roles);
export const BRANCH_STAFF_OK = 'branchStaffOk';
/** Mark a route (e.g. /checkin) as reachable by BRANCH_STAFF. */
export const AllowBranchStaff = () => SetMetadata(BRANCH_STAFF_OK, true);

/**
 * The header a client may still restate its brand in. Nothing is resolved from it: the claim decides, and
 * this name survives only so a client that still sends one can be noticed while the parse is removed.
 */
const BRAND_HEADER = 'x-brand-id';

const logger = new Logger('BrandWorkspaceGuard');

/**
 * How many times a request has named a brand its token's claim disagrees with, since this process started.
 *
 * The warning below is unreadable in practice: the platform's log API returns only the running container's
 * current tail and every deploy restarts it, so a line written twelve hours ago is gone before anyone looks.
 * A number on /health is the one form of this evidence that survives, and /health is read on every deploy.
 *
 * It is process-local on purpose. "Since boot" is the window a reader can reason about, and the counter
 * resetting on a restart is what tells them a new window started.
 */
export const brandHeaderMismatches = { sinceBoot: 0 };

/**
 * Resolves the brand from the caller's claim and enforces membership and role rules.
 *
 * The brand is the token's, and only the token's. A client that still sends `X-Brand-Id` gets the brand
 * its session is signed in to either way: a disagreement is recorded and ignored, never refused, because
 * a refusal is a stale tab failing in front of a person while a log line is what actually fixes it. With
 * the refusal gone, silence is the default outcome, which is why the record matters.
 */
@Injectable()
export class BrandWorkspaceGuard implements CanActivate {
  constructor(@Inject(DB) private readonly db: Db, private readonly reflector: Reflector) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest();
    const user = req.user as { id: string; role: Role; brandId?: string } | undefined;
    if (!user) throw new ForbiddenException();
    // No claim: the person's only brand is the answer, and a person in more than one has to say which -
    // guessing would put their request in a brand they did not choose. A header is not a way to say it:
    // the switch is what mints a claim, and reading a brand off the request is the thing being removed.
    let brandId = user.brandId;
    if (!brandId) {
      const memberships = await this.db
        .select({ brandId: schema.brandMembers.brandId })
        .from(schema.brandMembers)
        .where(eq(schema.brandMembers.userId, user.id));
      if (memberships.length === 1) brandId = memberships[0].brandId;
      // Belonging to no brand is a refusal, not a malformed request: an influencer calling a brand route
      // is not asking a question the guard can answer with "choose one". Several brands is a question.
      else if (memberships.length === 0) throw new ForbiddenException('This account belongs to no brand');
      else throw new BadRequestException('This session is signed in to more than one brand; choose one first');
    }

    this.recordSuppliedBrand(req, user, brandId);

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

  /**
   * Records a brand the client supplied that is not the one the session is signed in to, and does nothing
   * else. The fields are the ones that make a line worth having: without the user a stale tab and a
   * systemic problem read the same, and without the route it is one page or everything.
   */
  private recordSuppliedBrand(
    req: { headers: Record<string, unknown>; method?: string; originalUrl?: string; url?: string },
    user: { id: string },
    claim: string,
  ): void {
    const raw = req.headers[BRAND_HEADER];
    if (raw === undefined) return;
    const supplied = Array.isArray(raw) ? raw.join(', ') : String(raw);
    if (supplied === claim) return;
    brandHeaderMismatches.sinceBoot += 1;
    logger.warn(
      {
        event: 'BRAND_HEADER_MISMATCH',
        userId: user.id,
        claim,
        supplied,
        method: req.method,
        route: req.originalUrl ?? req.url,
      },
      'a client supplied a brand the session is not signed in to; the claim was used',
    );
  }
}
