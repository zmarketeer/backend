import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { BrandContext, Role } from '../../common/auth.types.js';
import { randomToken, sha256 } from '../../common/crypto.js';
import { hashPassword } from '../../common/password.js';
import { DB, schema, type Db } from '../../db/db.js';
import { AuthService } from '../auth/auth.service.js';

export const inviteSchema = z.object({
  email: z.string().email(),
  role: z.enum(['BRAND_MANAGER', 'BRANCH_STAFF', 'ORG_OWNER']),
  branchIds: z.array(z.string().uuid()).default([]),
});
export const acceptSchema = z.object({
  fullName: z.string().min(1),
  password: z.string().min(8).optional(),
});

const INVITE_TTL_DAYS = 7;

export const inviteStatuses = ['pending', 'accepted', 'all'] as const;
export type InviteStatus = (typeof inviteStatuses)[number];

@Injectable()
export class TeamService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly auth: AuthService,
  ) {}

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
        expiresAt: new Date(Date.now() + INVITE_TTL_DAYS * 86_400_000),
      })
      .returning();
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
      return id!;
    });

    const [user] = await this.db.select().from(schema.users).where(eq(schema.users.id, userId));
    return { ...(await this.auth.issueTokens(user.id, user.role)), brandId: invite.brandId };
  }
}
