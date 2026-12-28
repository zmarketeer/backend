import { BadRequestException, CanActivate, ExecutionContext, ForbiddenException, Inject, Injectable, Logger, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { and, eq } from 'drizzle-orm';
import type { BrandContext, Role } from '../../common/auth.types.js';
import type { Permission } from '../../common/permissions.js';
import { DB, schema, type Db } from '../../db/db.js';

export const ROLES_KEY = 'roles';

/**
 * The two role sets the newer roles were added to, route by route.
 *
 * Written as named sets rather than as repeated decorator lists so a reader can see the shape of each role
 * in one place: marketing is the campaign and content side, finance is the money side, and a route belongs
 * to one of them unless it genuinely serves both. ORG_OWNER and BRAND_MANAGER stay on both, which is what
 * they had before these roles existed - nothing was taken away from them here.
 */
export const MARKETING_ROLES: Role[] = ['ORG_OWNER', 'BRAND_MANAGER', 'MARKETING_MANAGER'];
export const FINANCE_ROLES: Role[] = ['ORG_OWNER', 'BRAND_MANAGER', 'FINANCE_MANAGER'];
export const MARKETING_AND_FINANCE_ROLES: Role[] = ['ORG_OWNER', 'BRAND_MANAGER', 'MARKETING_MANAGER', 'FINANCE_MANAGER'];
/** Restrict a brand-scoped route to the listed roles. Without it, any member role passes except BRANCH_STAFF. */
export const BrandRoles = (...roles: Role[]) => SetMetadata(ROLES_KEY, roles);
export const BRANCH_STAFF_OK = 'branchStaffOk';
export const PERMISSION_KEY = 'requiredPermissions';
/**
 * Name the codes a route needs, so a caller can reach it by holding one instead of by holding a role.
 *
 * Additive on purpose. A route that names roles keeps accepting exactly those roles, and a caller who holds one of
 * these codes passes too - that is the whole point of a per-person grant, and it is what lets a branch staff member
 * reach the dashboard her own branch scopes instead of meeting «Branch staff can only use check-in» on every screen.
 *
 * What it is not: a way to open a route to everyone. A caller with neither the role nor the code is still refused,
 * and the branch scope on the service behind the route is what keeps the numbers to her branches.
 */
export const RequirePermission = (...codes: Permission[]) => SetMetadata(PERMISSION_KEY, codes);
/** Mark a route (e.g. /checkin) as reachable by BRANCH_STAFF. */
export const AllowBranchStaff = () => SetMetadata(BRANCH_STAFF_OK, true);

/**
 * The header a client may still restate its brand in. Nothing is resolved from it: the claim decides, and
 * this name survives only so a client that still sends one can be noticed while the parse is removed.
 */
const BRAND_HEADER = 'x-brand-id';

const logger = new Logger('BrandWorkspaceGuard');

/**
 * What the brand guard saw, since this process started.
 *
 * The number that matters is `noClaim`: a brand-scoped request that arrived with no brand in its
 * token. Before this existed, the only counter here counted a client restating a brand the claim
 * disagreed with, and the portal stopped sending that header on 14 Dec - so it read zero for a
 * deployment in which every brand request was being refused, and a zero like that is worse than no
 * field at all because it is a number people trust. `headerMismatches` stays because it still means
 * something specific (a stale client, or a caller reaching across brands), but it is no longer the
 * headline.
 *
 * Process-local on purpose: "since boot" is the window a reader can reason about, and a counter
 * resetting on restart is what tells them a new window started.
 */
export const brandScopeCounters = {
  /** Brand-scoped requests that arrived with no brand in the token. */
  noClaim: 0,
  /** Of those, answered by resolving the caller's single membership - the fallback that keeps one-brand accounts working. */
  resolvedFromMembership: 0,
  /** Of those, refused because the account belongs to no brand at all. */
  refusedNoMembership: 0,
  /** Of those, refused because the account belongs to more than one brand and has not switched. */
  refusedAmbiguous: 0,
  /** Requests that supplied a brand header disagreeing with the claim; the claim was used either way. */
  headerMismatches: 0,
};

/**
 * The same measurement one level down: what the guard saw from branch staff, since this process started.
 *
 * `brandNoBranch` is the number asked for: a request that arrived with a brand in its token and no branch.
 * Only branch staff are counted, because a brand-level member carries no branch by design and counting them
 * would make the number permanently large and therefore ignored.
 */
export const branchScopeCounters = {
  /** Branch staff requests that arrived with a brand and no branch in the token. */
  brandNoBranch: 0,
  /** Of those, answered from the person's single assigned branch (an older token, or a session minted before the claim). */
  resolvedFromMembership: 0,
  /** Of those, refused because the person has several branches and has not chosen one. */
  refusedChoiceRequired: 0,
  /** Requests whose branch claim named a branch the person is not assigned to (a stale token after a reassignment). */
  refusedNotAssigned: 0,
};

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
    const user = req.user as { id: string; role: Role; brandId?: string; branchId?: string } | undefined;
    if (!user) throw new ForbiddenException();
    // No claim: the person's only brand is the answer, and a person in more than one has to say which -
    // guessing would put their request in a brand they did not choose. A header is not a way to say it:
    // the switch is what mints a claim, and reading a brand off the request is the thing being removed.
    let brandId = user.brandId;
    if (!brandId) {
      brandScopeCounters.noClaim += 1;
      const memberships = await this.db
        .select({ brandId: schema.brandMembers.brandId })
        .from(schema.brandMembers)
        .where(eq(schema.brandMembers.userId, user.id));
      if (memberships.length === 1) {
        brandId = memberships[0].brandId;
        brandScopeCounters.resolvedFromMembership += 1;
      }
      // Belonging to no brand is a refusal, not a malformed request: an influencer calling a brand route
      // is not asking a question the guard can answer with "choose one". Several brands is a question.
      else if (memberships.length === 0) {
        brandScopeCounters.refusedNoMembership += 1;
        this.warnClaimless(req, user.id, 'refused-no-membership', memberships.length);
        throw new ForbiddenException('This account belongs to no brand');
      } else {
        brandScopeCounters.refusedAmbiguous += 1;
        this.warnClaimless(req, user.id, 'refused-ambiguous', memberships.length);
        throw new BadRequestException('This session is signed in to more than one brand; choose one first');
      }
    }

    this.recordSuppliedBrand(req, user, brandId);

    const [member] = await this.db
      .select({
        id: schema.brandMembers.id,
        role: schema.brandMembers.role,
        // The person's own codes, read with the membership so a grant needs no second query on every request.
        // They live on the user, not the membership: a code is what someone may do, and the role is which side
        // of the platform they sit on - a grant that moved with the membership would be a second role.
        permissions: schema.users.permissions,
        // The brand's own state rides along on the membership read rather than costing a second query: a
        // brand that has been archived is not a workspace, whatever the membership still says.
        archivedAt: schema.brands.archivedAt,
      })
      .from(schema.brandMembers)
      .innerJoin(schema.brands, eq(schema.brands.id, schema.brandMembers.brandId))
      .innerJoin(schema.users, eq(schema.users.id, schema.brandMembers.userId))
      .where(and(eq(schema.brandMembers.userId, user.id), eq(schema.brandMembers.brandId, brandId)));
    if (!member) throw new ForbiddenException('Not a member of this brand');
    if (member.archivedAt) throw new ForbiddenException('This brand has been archived');

    const allowed = this.reflector.getAllAndOverride<Role[] | undefined>(ROLES_KEY, [ctx.getHandler(), ctx.getClass()]);
    const staffOk = this.reflector.getAllAndOverride<boolean>(BRANCH_STAFF_OK, [ctx.getHandler(), ctx.getClass()]);
    const needed = this.reflector.getAllAndOverride<Permission[] | undefined>(PERMISSION_KEY, [ctx.getHandler(), ctx.getClass()]) ?? [];
    const held = member.permissions ?? [];
    // Two doors, and a caller needs one of them: the role the route already names, or a code the route asks for.
    // Branch staff have no route by role, so for them the code is the only door - which is the change: the eleven
    // codes used to be enforced in the WhatsApp module alone while the brand routes read roles and nothing else.
    const byPermission = needed.some((code) => held.includes(code));
    const byRole = !allowed || allowed.includes(member.role);
    // A route may name BRANCH_STAFF in its own role list, and that is a door like any other. The branch-staff path
    // used to consult only `@AllowBranchStaff` or a code, so a route that granted her by role still answered
    // «Branch staff can only use check-in» - which is what `GET /v1/brand/branches/:id/working-hours` did, on a
    // card she owns, and why her branch card read «تعذر تحميل المواعيد».
    //
    // Not `byRole`: that is true for every route with no role list at all, and reading it here would open every
    // unscoped brand route to branch staff. The door is the route naming her, nothing less.
    const namedForBranchStaff = allowed?.includes('BRANCH_STAFF') ?? false;
    if (member.role === 'BRANCH_STAFF') {
      if (!staffOk && !byPermission && !namedForBranchStaff) throw new ForbiddenException('Branch staff can only use check-in');
    } else if (!byRole && !byPermission) {
      throw new ForbiddenException('Insufficient role');
    }

    const rows = await this.db
      .select({ branchId: schema.brandMemberBranches.branchId })
      .from(schema.brandMemberBranches)
      .where(eq(schema.brandMemberBranches.memberId, member.id));
    let branchIds = rows.map((r) => r.branchId);
    // Branch staff must be scoped to at least one branch.
    if (member.role === 'BRANCH_STAFF' && branchIds.length === 0) throw new ForbiddenException('No branch assigned');
    if (member.role === 'BRANCH_STAFF') {
      if (user.branchId) {
        // The branch is the token's, as the brand is. It is still checked against the assignment, because the
        // token outlives a reassignment and a claim for a branch the person was moved out of must not work.
        if (!branchIds.includes(user.branchId)) {
          branchScopeCounters.refusedNotAssigned += 1;
          throw new ForbiddenException('Not assigned to this branch');
        }
        branchIds = [user.branchId];
      } else {
        branchScopeCounters.brandNoBranch += 1;
        if (branchIds.length === 1) {
          branchScopeCounters.resolvedFromMembership += 1;
        } else {
          // Several branches and no choice: the answer is a question, as it is for brands. The switch mints the
          // claim, and a person's whole set of branches is not a scope they were ever asked to work in.
          branchScopeCounters.refusedChoiceRequired += 1;
          throw new BadRequestException({
            code: 'BRANCH_CHOICE_REQUIRED',
            message: 'This session is signed in to a brand with several of your branches; choose a branch first',
            branchIds,
          });
        }
      }
    }

    req.brand = { brandId, role: member.role, branchIds } satisfies BrandContext;
    return true;
  }

  /**
   * A claimless brand-scoped request that was refused, with the route that sent it.
   *
   * The counters say a number moved; they cannot say which flow moved it, and the last time this number was
   * read the honest answer was "some multi-brand session, we cannot tell you which page". A route and a method
   * cost nothing here and turn the next move of that number into a named flow. Only refusals are logged: a
   * claimless request that resolves from a single membership is the fallback working, not an incident, and
   * logging it would bury the ones that matter.
   */
  private warnClaimless(
    req: { method?: string; originalUrl?: string; url?: string },
    userId: string,
    outcome: 'refused-no-membership' | 'refused-ambiguous',
    memberships: number,
  ): void {
    logger.warn(
      {
        event: 'BRAND_CLAIM_MISSING',
        userId,
        outcome,
        memberships,
        method: req.method,
        route: req.originalUrl ?? req.url,
      },
      'a brand-scoped request arrived with no brand in the token and was refused',
    );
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
    brandScopeCounters.headerMismatches += 1;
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
