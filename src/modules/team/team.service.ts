import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { SettingsService } from '../platform/settings.service.js';
import { and, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { BrandContext, Role } from '../../common/auth.types.js';
import { randomToken, sha256 } from '../../common/crypto.js';
import { hashPassword } from '../../common/password.js';
import { defaultPermissionsFor } from '../../common/permissions.js';
import { DB, schema, type Db } from '../../db/db.js';
import { AuthService } from '../auth/auth.service.js';
import { recordAudit } from '../platform/audit.service.js';

export const inviteSchema = z.object({
  email: z.string().email(),
  // The two newer roles are invitable too, otherwise a brand could never have one: the role exists on the
  // guard and nowhere a person could be given it.
  role: z.enum(['BRAND_MANAGER', 'BRANCH_STAFF', 'ORG_OWNER', 'MARKETING_MANAGER', 'FINANCE_MANAGER']),
  branchIds: z.array(z.string().uuid()).default([]),
});
export const acceptSchema = z.object({
  fullName: z.string().min(1),
  password: z.string().min(8).optional(),
});

export const updateMemberSchema = z.object({
  role: z.enum(['ORG_OWNER', 'BRAND_MANAGER', 'BRANCH_STAFF', 'MARKETING_MANAGER', 'FINANCE_MANAGER']),
  branchIds: z.array(z.string().uuid()).default([]),
});

export const inviteStatuses = ['pending', 'accepted', 'all'] as const;
export type InviteStatus = (typeof inviteStatuses)[number];

export const rosterStatuses = ['all', 'members', 'invites'] as const;
export type RosterStatus = (typeof rosterStatuses)[number];

/** A row of the team table: a member, or a pending invite drawn as a body row beside them. */
/**
 * The state a team row is in, which is not the same question as its kind.
 *
 * A member is ACTIVE or SUSPENDED; an invite is PENDING or EXPIRED. Before this, a row said only
 * `kind`, and the invite query filtered on `acceptedAt IS NULL` and never looked at the date, so an
 * invite that ran out three weeks ago drew as a person waiting to join. A brand reading that thinks
 * its team is bigger than it is, and it never sends the invite again.
 */
export type RosterState = 'ACTIVE' | 'SUSPENDED' | 'PENDING' | 'EXPIRED';

export interface RosterRow {
  kind: 'MEMBER' | 'INVITE';
  state: RosterState;
  id: string;
  memberId: string | null;
  userId: string | null;
  inviteId: string | null;
  email: string;
  fullName: string | null;
  role: string;
  isActive: boolean | null;
  branchIds: string[];
  expiresAt: Date | null;
}

@Injectable()
export class TeamService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly auth: AuthService,
    private readonly settings: SettingsService,
  ) {}

  /**
   * The organization a brand's rows are written under: the audience that may read them back.
   *
   * It takes the handle it must read through, because a caller inside a transaction has to pass `tx`.
   * Reading through the pool from inside an open transaction waits for the connection the transaction
   * already holds, which on a single-connection driver is a deadlock rather than a slow query.
   */
  private async organizationOf(db: Db, brandId: string): Promise<string | null> {
    const [brand] = await db
      .select({ organizationId: schema.brands.organizationId })
      .from(schema.brands)
      .where(eq(schema.brands.id, brandId));
    return brand?.organizationId ?? null;
  }

  async invite(ctx: BrandContext, input: z.infer<typeof inviteSchema>) {
    if (input.role === 'BRANCH_STAFF' && input.branchIds.length === 0) {
      throw new BadRequestException('Branch staff must be scoped to at least one branch');
    }
    if (input.branchIds.length) {
      const owned = await this.db
        .select({ id: schema.branches.id })
        .from(schema.branches)
        .where(eq(schema.branches.brandId, ctx.brandId));
      const ownedIds = new Set(owned.map((b) => b.id));
      const unknown = input.branchIds.filter((id) => !ownedIds.has(id));
      if (unknown.length) throw new BadRequestException({ message: 'Branches do not belong to this brand', unknown });
    }
    const [existingUser] = await this.db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(sql`lower(${schema.users.email}) = lower(${input.email})`);
    if (existingUser) {
      const [member] = await this.db
        .select({ id: schema.brandMembers.id })
        .from(schema.brandMembers)
        .where(and(eq(schema.brandMembers.userId, existingUser.id), eq(schema.brandMembers.brandId, ctx.brandId)));
      if (member) throw new ConflictException('This person is already on the brand team');
    }

    // One live invite per address: two tokens for the same person means one dies the moment they
    // use the other, and the second email looks broken.
    const [pending] = await this.db
      .select({ id: schema.teamInvites.id, email: schema.teamInvites.email, role: schema.teamInvites.role, expiresAt: schema.teamInvites.expiresAt })
      .from(schema.teamInvites)
      .where(
        and(
          eq(schema.teamInvites.brandId, ctx.brandId),
          sql`lower(${schema.teamInvites.email}) = lower(${input.email})`,
          isNull(schema.teamInvites.acceptedAt),
        ),
      );
    if (pending) {
      throw new ConflictException({
        message: 'An invite for this address is already pending',
        invite: { id: pending.id, email: pending.email, role: pending.role, expiresAt: pending.expiresAt },
      });
    }

    const token = randomToken();
    const [invite] = await this.db
      .insert(schema.teamInvites)
      .values({
        brandId: ctx.brandId,
        email: input.email.toLowerCase(),
        role: input.role as Role,
        branchIds: input.branchIds,
        tokenHash: sha256(token),
        expiresAt: new Date(Date.now() + (await this.settings.get('team')).inviteTtlDays * 86_400_000),
      })
      .returning();
    // Membership starts here: who was invited, by whom, to which role and which branches.
    await recordAudit(this.db, {
      scope: 'BRAND',
      organizationId: await this.organizationOf(this.db, ctx.brandId),
      actorUserId: null,
      actorKind: 'SYSTEM',
      action: 'MEMBER_INVITED',
      subjectKind: 'BRAND_MEMBER_INVITE',
      subjectId: invite.id,
      to: { email: invite.email, role: invite.role, branchIds: input.branchIds },
      metadata: { brandId: ctx.brandId },
    });
    return { id: invite.id, email: invite.email, role: invite.role, expiresAt: invite.expiresAt, token };
  }

  async listInvites(ctx: BrandContext, paging: { page: number; pageSize: number; status: InviteStatus }) {
    // The screen that lists invites lists the pending ones, so the filter has to be the server's:
    // filtering a page in the browser hides rows and makes the total describe a different list.
    const scope =
      paging.status === 'pending'
        ? isNull(schema.teamInvites.acceptedAt)
        : paging.status === 'accepted'
          ? isNotNull(schema.teamInvites.acceptedAt)
          : undefined;
    const where = scope ? and(eq(schema.teamInvites.brandId, ctx.brandId), scope) : eq(schema.teamInvites.brandId, ctx.brandId);
    const [items, [{ count }]] = await Promise.all([
      this.db
      .select({
        id: schema.teamInvites.id,
        email: schema.teamInvites.email,
        role: schema.teamInvites.role,
        branchIds: schema.teamInvites.branchIds,
        expiresAt: schema.teamInvites.expiresAt,
        acceptedAt: schema.teamInvites.acceptedAt,
      })
      .from(schema.teamInvites)
      .where(where)
      // Newest first, and never unordered: a page boundary needs a stable order or rows repeat.
      // Two invites created in the same second share an expiry, so the id breaks the tie.
      .orderBy(desc(schema.teamInvites.expiresAt), desc(schema.teamInvites.id))
      .limit(paging.pageSize)
      .offset((paging.page - 1) * paging.pageSize),
      this.db.select({ count: sql<number>`count(*)::int` }).from(schema.teamInvites).where(where),
    ]);
    return { items, total: count, limit: paging.pageSize, page: paging.page };
  }

  async listMembers(ctx: BrandContext, paging: { page: number; pageSize: number }) {
    const where = eq(schema.brandMembers.brandId, ctx.brandId);
    const [items, [{ count }]] = await Promise.all([
      this.db
      .select({
        memberId: schema.brandMembers.id,
        userId: schema.users.id,
        email: schema.users.email,
        fullName: schema.users.fullName,
        role: schema.brandMembers.role,
        isActive: schema.users.isActive,
      })
      .from(schema.brandMembers)
      .innerJoin(schema.users, eq(schema.users.id, schema.brandMembers.userId))
      .where(where)
      // A list that reorders itself between renders reads as someone joining or leaving: the owner
      // stays first, everyone else follows by name. Two people can share a name, and a page boundary
      // over a tie repeats or drops a row, so the user id settles it.
      .orderBy(sql`case when ${schema.brandMembers.role} = 'ORG_OWNER' then 0 else 1 end`, schema.users.fullName, schema.users.id)
      .limit(paging.pageSize)
      .offset((paging.page - 1) * paging.pageSize),
      this.db.select({ count: sql<number>`count(*)::int` }).from(schema.brandMembers).where(where),
    ]);
    return { items, total: count, limit: paging.pageSize, page: paging.page };
  }

  /**
   * One page of the team as the screen draws it: the members, then the pending invites.
   *
   * The export is a single table where a pending invite is a body row, so the screen reads one
   * collection and one count instead of two lists. The page is taken from that concatenation, and
   * each part keeps its own stable order, so a page boundary cannot repeat or drop a row.
   */
  async listRoster(ctx: BrandContext, paging: { page: number; pageSize: number; status: RosterStatus }) {
    const memberWhere = eq(schema.brandMembers.brandId, ctx.brandId);
    const inviteWhere = and(eq(schema.teamInvites.brandId, ctx.brandId), isNull(schema.teamInvites.acceptedAt));
    const [memberCount, inviteCount, ownerCount] = await Promise.all([
      paging.status === 'invites' ? Promise.resolve(0) : this.countOf(schema.brandMembers, memberWhere),
      paging.status === 'members' ? Promise.resolve(0) : this.countOf(schema.teamInvites, inviteWhere),
      // How many owners the brand has, not how many are on this page. The screen disables a row action
      // on the last owner, and a count taken from the rows it happens to be holding would disable the
      // wrong row as soon as the team outgrows one page.
      this.countOf(schema.brandMembers, and(memberWhere, eq(schema.brandMembers.role, 'ORG_OWNER'))),
    ]);
    const offset = (paging.page - 1) * paging.pageSize;
    const items: RosterRow[] = [];
    if (offset < memberCount) {
      const take = Math.min(paging.pageSize, memberCount - offset);
      items.push(...(await this.memberRows(memberWhere, take, offset)));
    }
    if (items.length < paging.pageSize && inviteCount > 0) {
      // Once the page runs past the members, the remainder comes from the invites, starting at the
      // row the members ended on rather than at the page offset.
      const inviteOffset = Math.max(0, offset - memberCount);
      items.push(...(await this.inviteRows(inviteWhere, paging.pageSize - items.length, inviteOffset)));
    }
    return { items, total: memberCount + inviteCount, limit: paging.pageSize, page: paging.page, ownerCount };
  }

  private countOf(table: any, where: any) {
    return this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(table)
      .where(where)
      .then((rows: { count: number }[]) => rows[0]?.count ?? 0);
  }

  /** One page of members in the list's order, with the branches each one is scoped to. */
  private async memberRows(where: any, limit: number, offset: number): Promise<RosterRow[]> {
    const rows = await this.db
      .select({
        memberId: schema.brandMembers.id,
        userId: schema.users.id,
        email: schema.users.email,
        fullName: schema.users.fullName,
        role: schema.brandMembers.role,
        isActive: schema.users.isActive,
      })
      .from(schema.brandMembers)
      .innerJoin(schema.users, eq(schema.users.id, schema.brandMembers.userId))
      .where(where)
      .orderBy(sql`case when ${schema.brandMembers.role} = 'ORG_OWNER' then 0 else 1 end`, schema.users.fullName, schema.users.id)
      .limit(limit)
      .offset(offset);
    if (rows.length === 0) return [];
    const scoped = await this.db
      .select({ memberId: schema.brandMemberBranches.memberId, branchId: schema.brandMemberBranches.branchId })
      .from(schema.brandMemberBranches)
      .where(inArray(schema.brandMemberBranches.memberId, rows.map((row) => row.memberId)));
    return rows.map((row) => ({
      kind: 'MEMBER' as const,
      // A deactivated account keeps its row: the membership is real and the person may come back, so the
      // screen says SUSPENDED rather than dropping somebody from the team list without a word.
      state: (row.isActive ? 'ACTIVE' : 'SUSPENDED') as RosterState,
      id: row.memberId,
      memberId: row.memberId,
      userId: row.userId,
      inviteId: null,
      email: row.email,
      fullName: row.fullName,
      role: row.role,
      isActive: row.isActive,
      // Empty means every branch, and the screen prints the all-branches wording for it, the same as
      // an invite that was not narrowed to any.
      branchIds: scoped.filter((link) => link.memberId === row.memberId).map((link) => link.branchId),
      expiresAt: null,
    }));
  }

  /** One page of pending invites, newest first, in the same row shape as a member. */
  private async inviteRows(where: any, limit: number, offset: number): Promise<RosterRow[]> {
    const rows = await this.db
      .select({
        inviteId: schema.teamInvites.id,
        email: schema.teamInvites.email,
        role: schema.teamInvites.role,
        branchIds: schema.teamInvites.branchIds,
        expiresAt: schema.teamInvites.expiresAt,
      })
      .from(schema.teamInvites)
      .where(where)
      .orderBy(desc(schema.teamInvites.expiresAt), desc(schema.teamInvites.id))
      .limit(limit)
      .offset(offset);
    // Read once for the page rather than per row: every invite on the page is compared to the same instant,
    // so two rows cannot disagree about whether the same moment has passed.
    const now = Date.now();
    return rows.map((row) => ({
      kind: 'INVITE' as const,
      state: (row.expiresAt.getTime() > now ? 'PENDING' : 'EXPIRED') as RosterState,
      id: row.inviteId,
      memberId: null,
      userId: null,
      inviteId: row.inviteId,
      email: row.email,
      fullName: null,
      role: row.role,
      isActive: null,
      branchIds: row.branchIds,
      expiresAt: row.expiresAt,
    }));
  }

  /** Accepting an invite creates or reuses the user, then scopes them to the brand and branches. */
  /** What the accept screen shows before anyone types anything: who invited them, as what, and
   * whether the token is still good. A used or expired invite answers with its own state rather
   * than a blank page, because seven days will pass. */
  async previewInvite(token: string) {
    const [row] = await this.db
      .select({
        email: schema.teamInvites.email,
        role: schema.teamInvites.role,
        expiresAt: schema.teamInvites.expiresAt,
        acceptedAt: schema.teamInvites.acceptedAt,
        brandName: schema.brands.name,
        organizationName: schema.organizations.name,
      })
      .from(schema.teamInvites)
      .innerJoin(schema.brands, eq(schema.brands.id, schema.teamInvites.brandId))
      .innerJoin(schema.organizations, eq(schema.organizations.id, schema.brands.organizationId))
      .where(eq(schema.teamInvites.tokenHash, sha256(token)));
    if (!row) throw new NotFoundException('Invite not found');
    return { ...row, expired: row.expiresAt < new Date(), used: row.acceptedAt !== null };
  }

  async accept(token: string, input: z.infer<typeof acceptSchema>) {
    const [invite] = await this.db
      .select()
      .from(schema.teamInvites)
      .where(and(eq(schema.teamInvites.tokenHash, sha256(token)), isNull(schema.teamInvites.acceptedAt)));
    if (!invite) throw new NotFoundException('Invite not found or already used');
    if (invite.expiresAt < new Date()) throw new ForbiddenException('Invite expired');

    const [existing] = await this.db
      .select()
      .from(schema.users)
      .where(sql`lower(${schema.users.email}) = lower(${invite.email})`);

    const userId = await this.db.transaction(async (tx) => {
      let id = existing?.id;
      if (!existing) {
        if (!input.password) throw new BadRequestException('Password is required for a new account');
        const [created] = await tx
          .insert(schema.users)
          .values({
            email: invite.email,
            passwordHash: await hashPassword(input.password),
            fullName: input.fullName,
            role: invite.role,
            // A branch-staff account invited from the team screen starts with the branch-scoped codes, the same
            // way one created by an admin does. An existing account keeps whatever it already holds.
            permissions: defaultPermissionsFor(invite.role),
          })
          .returning();
        id = created.id;
      }
      const [member] = await tx
        .insert(schema.brandMembers)
        .values({ userId: id!, brandId: invite.brandId, role: invite.role })
        .onConflictDoUpdate({
          target: [schema.brandMembers.userId, schema.brandMembers.brandId],
          set: { role: invite.role },
        })
        .returning();
      const branchIds = invite.branchIds ?? [];
      if (branchIds.length) {
        await tx
          .insert(schema.brandMemberBranches)
          .values(branchIds.map((branchId) => ({ memberId: member.id, branchId })))
          .onConflictDoNothing();
      }
      await tx.update(schema.teamInvites).set({ acceptedAt: new Date() }).where(eq(schema.teamInvites.id, invite.id));
      await tx.insert(schema.inviteAcceptances).values({ inviteId: invite.id, userId: id! }).onConflictDoNothing();
      await recordAudit(tx as never, {
        scope: 'BRAND',
        organizationId: await this.organizationOf(tx as never, invite.brandId),
        actorUserId: id!,
        action: 'MEMBER_JOINED',
        subjectKind: 'BRAND_MEMBER',
        subjectId: member.id,
        from: null,
        to: { role: invite.role, branchIds },
        metadata: { brandId: invite.brandId, inviteId: invite.id },
      });
      return id!;
    });

    const [user] = await this.db.select().from(schema.users).where(eq(schema.users.id, userId));
    // The token is minted for the brand the invite just joined. An accepted invite lands a person
    // inside a brand, so a session that came back claimless would be refused by every brand route
    // until something switched it - the API's own contract answering "no brand" to a request that
    // has one. The branch follows the rule the switch already uses: a branch staff member in exactly
    // one branch carries it, and anyone else carries none.
    const branchIds = invite.branchIds ?? [];
    const branchId = invite.role === 'BRANCH_STAFF' && branchIds.length === 1 ? branchIds[0] : null;
    return {
      ...(await this.auth.issueTokens(user.id, user.role, { brandId: invite.brandId, branchId })),
      brandId: invite.brandId,
    };
  }

  /**
   * Change one member's role and branch scope.
   *
   * The brand's memberships are locked for the duration, because the last-owner rule is a count and a
   * count outside a lock is a race: two owners demoting each other at the same moment would both read
   * "there is another owner" and both succeed, and the brand would be left with nobody who can pay a
   * bill or invite a replacement. Only an owner may touch an owner's role, whatever else the actor is.
   */
  async updateMember(ctx: BrandContext, actorUserId: string, memberId: string, input: z.infer<typeof updateMemberSchema>) {
    return this.db.transaction(async (tx) => {
      const members = await tx
        .select()
        .from(schema.brandMembers)
        .where(eq(schema.brandMembers.brandId, ctx.brandId))
        .for('update');
      // A member of another brand is not found here rather than forbidden: a 403 would confirm the id.
      const target = members.find((m) => m.id === memberId);
      if (!target) throw new NotFoundException('Member not found');
      if (target.role === 'ORG_OWNER' && ctx.role !== 'ORG_OWNER') {
        throw new ForbiddenException('Only an owner can change an owner');
      }
      if (target.role === 'ORG_OWNER' && input.role !== 'ORG_OWNER' && members.filter((m) => m.role === 'ORG_OWNER').length <= 1) {
        throw new ConflictException('A brand must keep at least one owner');
      }
      if (input.role === 'BRANCH_STAFF' && input.branchIds.length === 0) {
        throw new BadRequestException('Branch staff must be scoped to at least one branch');
      }
      if (input.branchIds.length) {
        const owned = await tx.select({ id: schema.branches.id }).from(schema.branches).where(eq(schema.branches.brandId, ctx.brandId));
        const ownedIds = new Set(owned.map((b) => b.id));
        const unknown = input.branchIds.filter((id) => !ownedIds.has(id));
        if (unknown.length) throw new BadRequestException({ message: 'Branches do not belong to this brand', unknown });
      }

      const before = await tx
        .select({ branchId: schema.brandMemberBranches.branchId })
        .from(schema.brandMemberBranches)
        .where(eq(schema.brandMemberBranches.memberId, memberId));
      await tx.update(schema.brandMembers).set({ role: input.role }).where(eq(schema.brandMembers.id, memberId));
      await tx.delete(schema.brandMemberBranches).where(eq(schema.brandMemberBranches.memberId, memberId));
      if (input.branchIds.length) {
        await tx.insert(schema.brandMemberBranches).values(input.branchIds.map((branchId) => ({ memberId, branchId })));
      }
      // The audit trail is the record of a membership change now, not a second table beside it.
      await recordAudit(tx as never, {
        scope: 'BRAND',
        organizationId: await this.organizationOf(tx as never, ctx.brandId),
        actorUserId,
        action: 'MEMBER_ROLE_CHANGED',
        subjectKind: 'BRAND_MEMBER',
        subjectId: memberId,
        from: { role: target.role, branchIds: before.map((b) => b.branchId) },
        to: { role: input.role, branchIds: input.branchIds },
        metadata: { brandId: ctx.brandId, targetUserId: target.userId },
      });
      return { memberId, role: input.role, branchIds: input.branchIds };
    });
  }

  /**
   * Remove one member from the brand. The account itself survives: the person may belong to another
   * brand, and deleting a login to take away one membership would be a lie about who they are. The
   * branch links cascade with the membership, so they are read first and kept on the event row.
   */
  async removeMember(ctx: BrandContext, actorUserId: string, memberId: string) {
    return this.db.transaction(async (tx) => {
      const members = await tx
        .select()
        .from(schema.brandMembers)
        .where(eq(schema.brandMembers.brandId, ctx.brandId))
        .for('update');
      const target = members.find((m) => m.id === memberId);
      if (!target) throw new NotFoundException('Member not found');
      if (target.role === 'ORG_OWNER' && ctx.role !== 'ORG_OWNER') {
        throw new ForbiddenException('Only an owner can remove an owner');
      }
      if (target.role === 'ORG_OWNER' && members.filter((m) => m.role === 'ORG_OWNER').length <= 1) {
        throw new ConflictException('A brand must keep at least one owner');
      }
      const before = await tx
        .select({ branchId: schema.brandMemberBranches.branchId })
        .from(schema.brandMemberBranches)
        .where(eq(schema.brandMemberBranches.memberId, memberId));
      await tx.delete(schema.brandMembers).where(eq(schema.brandMembers.id, memberId));
      await recordAudit(tx as never, {
        scope: 'BRAND',
        organizationId: await this.organizationOf(tx as never, ctx.brandId),
        actorUserId,
        action: 'MEMBER_REMOVED',
        subjectKind: 'BRAND_MEMBER',
        subjectId: memberId,
        from: { role: target.role, branchIds: before.map((b) => b.branchId) },
        to: null,
        metadata: { brandId: ctx.brandId, targetUserId: target.userId },
      });
      return { memberId, removed: true };
    });
  }
}
