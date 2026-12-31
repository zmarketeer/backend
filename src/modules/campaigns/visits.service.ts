import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import type { BrandContext } from '../../common/auth.types.js';
import { randomToken, readableCode } from '../../common/crypto.js';
import { asHHMM, isVisitToday, zonedVisitSlot } from '../../common/local-day.js';
import { DB, schema, type Db } from '../../db/db.js';
import { closedVisitDayNames, deriveVisitWindows, hasOpenVisitHours, loadBranchWorkingHours } from '../brands/visit-windows.js';
import type { Executor } from '../notifications/notifications.service.js';
import { recordAudit } from '../platform/audit.service.js';
import { CampaignMetricsService } from './campaign-metrics.service.js';
import { assertExecutionTransition, OCCUPYING_EXECUTION } from './state.js';
import { narrowToCampaignWindows } from './campaign-visit-windows.js';

export type DerivedVisitWindowNotice = {
  branchId: string;
  branchName: string;
  dayOfWeek: number;
  startsAt: string;
  endsAt: string;
  maxVisitors: number;
};

export async function ensureCampaignVisitWindows(db: Db, campaignId: string): Promise<DerivedVisitWindowNotice[]> {
  const branches = await db
    .select({ id: schema.branches.id, name: schema.branches.name })
    .from(schema.campaignBranches)
    .innerJoin(schema.branches, eq(schema.branches.id, schema.campaignBranches.branchId))
    .where(eq(schema.campaignBranches.campaignId, campaignId));

  const derived: DerivedVisitWindowNotice[] = [];
  for (const branch of branches) {
    derived.push(...(await ensureBranchVisitWindows(db, branch)));
  }
  return derived;
}

export async function ensureBranchVisitWindows(
  db: Db,
  branch: { id: string; name: string },
): Promise<DerivedVisitWindowNotice[]> {
  const [existing] = await db
    .select({ id: schema.visitWindows.id })
    .from(schema.visitWindows)
    .where(eq(schema.visitWindows.branchId, branch.id))
    .limit(1);
  if (existing) return [];

  const hours = await loadBranchWorkingHours(db, branch.id);
  const windows = deriveVisitWindows(hours);
  if (windows.length > 0) {
    await db.insert(schema.visitWindows).values(windows.map((w) => ({ branchId: branch.id, ...w })));
    return windows.map((w) => ({ branchId: branch.id, branchName: branch.name, ...w }));
  }
  if (hasOpenVisitHours(hours)) {
    const closed = closedVisitDayNames(hours);
    throw new ConflictException(
      `الفرع ${branch.name} يعرض مواعيد زيارة${closed.length ? ` وأيام الزيارة فيه مغلقة: ${closed.join('، ')}` : ''}، ولا يمكن اشتقاق أي نافذة زيارة منه. اضبط مواعيد الزيارة أو أنشئ النوافذ أولاً.`,
    );
  }
  return [];
}

@Injectable()
export class VisitsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly metrics: CampaignMetricsService,
  ) {}

  async checkIn(ctx: BrandContext, token: string, branchId?: string) {
    const [invitation] = await this.db
      .select({
        id: schema.invitations.id,
        status: schema.invitations.status,
        executionStatus: schema.invitations.executionStatus,
        branchId: schema.invitations.branchId,
        visitAt: schema.invitations.visitAt,
        campaignId: schema.invitations.campaignId,
        campaignBrandId: schema.campaigns.brandId,
        branchCountry: schema.branches.countryCode,
      })
      .from(schema.invitations)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .leftJoin(schema.branches, eq(schema.branches.id, schema.invitations.branchId))
      .where(eq(schema.invitations.qrToken, token));
    if (!invitation || invitation.campaignBrandId !== ctx.brandId) throw new NotFoundException('Invalid check-in code');
    if (branchId && invitation.branchId !== branchId) {
      throw new ConflictException('This visit belongs to another branch');
    }
    if (ctx.branchIds.length && invitation.branchId && !ctx.branchIds.includes(invitation.branchId)) {
      throw new ForbiddenException('This visit belongs to another branch');
    }
    assertExecutionTransition(invitation.executionStatus as never, 'CHECKED_IN');
    // The booking was made on the branch's own clock, so "today" is read on that same clock - see isVisitToday.
    // Read on the UTC day, a visit booked just after midnight could not be checked in later that same day, and
    // a visit from the previous evening was accepted just after midnight.
    if (!invitation.visitAt || !isVisitToday(invitation.branchCountry, invitation.visitAt)) {
      throw new ConflictException('The visit is not booked for today');
    }
    const updated = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(schema.invitations)
        .set({ executionStatus: 'CHECKED_IN', checkedInAt: new Date(), updatedAt: new Date() })
        .where(eq(schema.invitations.id, invitation.id))
        .returning();
      return row;
    });
    await this.metrics.bumpMetric(invitation.campaignId, { visits: 1 });
    return updated;
  }

  async bookVisit(invitationId: string, visitAt: Date, actorUserId: string | null = null) {
    if (visitAt.getTime() < Date.now() - 86_400_000) throw new ConflictException('Visit date is in the past');
    return this.db.transaction(async (tx) => {
      const [invitation] = await tx.select().from(schema.invitations).where(eq(schema.invitations.id, invitationId)).for('update');
      if (!invitation) throw new NotFoundException('Invitation not found');
      if (invitation.status !== 'COMPLETED') {
        throw new ConflictException('A visit can be booked only once the agreement is complete');
      }
      assertExecutionTransition(invitation.executionStatus as never, 'BOOKED');
      if (!invitation.branchId) throw new ConflictException('This invitation has no branch, so it has no visit windows');
      const [branch] = await tx
        .select({ countryCode: schema.branches.countryCode })
        .from(schema.branches)
        .where(eq(schema.branches.id, invitation.branchId));
      if (!branch) throw new NotFoundException('Branch not found');
      const slot = zonedVisitSlot(branch.countryCode, visitAt);
      // The campaign's own choice, not the branch's whole day: the read offers her only the windows the brand
      // ticked, and the write has to hold the same line or a direct call could book a time she was never offered.
      const windows = await narrowToCampaignWindows(
        tx,
        invitation.campaignId,
        invitation.branchId,
        await tx
          .select()
          .from(schema.visitWindows)
          .where(and(eq(schema.visitWindows.branchId, invitation.branchId), eq(schema.visitWindows.dayOfWeek, slot.dayOfWeek))),
      );
      if (!windows.length) {
        // Two different empty answers, and she has to be able to tell them apart. A branch that has published
        // nothing is a wait; a campaign whose chosen window the branch has moved out from under is a refusal that
        // names the campaign, because otherwise the only sentence she can carry to the brand blames the branch and
        // the brand has nothing to look at.
        const [chosen] = await tx
          .select({ id: schema.campaignBranchSlots.id })
          .from(schema.campaignBranchSlots)
          .where(
            and(
              eq(schema.campaignBranchSlots.campaignId, invitation.campaignId),
              eq(schema.campaignBranchSlots.branchId, invitation.branchId),
            ),
          )
          .limit(1);
        if (chosen) {
          const [campaign] = await tx
            .select({ name: schema.campaigns.name })
            .from(schema.campaigns)
            .where(eq(schema.campaigns.id, invitation.campaignId));
          throw new ConflictException(
            `مواعيد الزيارة المتفق عليها في حملة «${campaign?.name ?? ''}» لم تعد متاحة في هذا الفرع، لذلك لا يمكن تحديد موعد. يمكنك التواصل مع المعلن لتعديل مواعيد الحملة.`,
          );
        }
        throw new ConflictException(
          'لم ينشر المعلن مواعيد الزيارة لهذا الفرع بعد. ستظهر المواعيد هنا فور إتاحتها، ويمكنك قبول الدعوة والانتظار دون أن تفقدي المشاركة.',
        );
      }
      const window = windows.find((row) => asHHMM(row.startsAt) <= slot.hhmm && slot.hhmm < asHHMM(row.endsAt));
      if (!window) throw new ConflictException('The requested time is outside this branch visit windows');
      await tx.select({ id: schema.visitWindows.id }).from(schema.visitWindows).where(eq(schema.visitWindows.id, window.id)).for('update');
      const held = await tx
        .select({ visitAt: schema.invitations.visitAt })
        .from(schema.invitations)
        .where(
          and(
            eq(schema.invitations.branchId, invitation.branchId),
            inArray(schema.invitations.executionStatus, OCCUPYING_EXECUTION),
          ),
        );
      const taken = held.filter((row) => {
        if (!row.visitAt) return false;
        const other = zonedVisitSlot(branch.countryCode, new Date(row.visitAt));
        return other.dateKey === slot.dateKey && other.hhmm >= asHHMM(window.startsAt) && other.hhmm < asHHMM(window.endsAt);
      }).length;
      if (taken >= window.maxVisitors) throw new ConflictException('This visit window is fully booked');
      const [updated] = await tx
        .update(schema.invitations)
        .set({
          executionStatus: 'BOOKED',
          visitAt,
          qrToken: invitation.qrToken ?? randomToken(16),
          couponCode: invitation.couponCode ?? `ZM-${readableCode(6)}`,
          trackingCode: invitation.trackingCode ?? randomToken(6),
          updatedAt: new Date(),
        })
        .where(eq(schema.invitations.id, invitationId))
        .returning();
      await this.auditVisitBooked(tx, updated, invitation, actorUserId);
      return updated;
    });
  }

  private async auditVisitBooked(
    exec: Executor,
    updated: typeof schema.invitations.$inferSelect,
    previous: typeof schema.invitations.$inferSelect,
    actorUserId: string | null,
  ) {
    const [campaign] = await exec
      .select({ brandId: schema.campaigns.brandId })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, updated.campaignId));
    if (!campaign) return;
    const [brand] = await exec
      .select({ organizationId: schema.brands.organizationId })
      .from(schema.brands)
      .where(eq(schema.brands.id, campaign.brandId));
    await recordAudit(exec as never, {
      scope: 'BRAND',
      organizationId: brand?.organizationId ?? null,
      actorUserId,
      actorKind: actorUserId ? 'USER' : 'SYSTEM',
      action: 'INVITATION_VISIT_BOOKED',
      subjectKind: 'INVITATION',
      subjectId: updated.id,
      from: { executionStatus: previous.executionStatus, visitAt: previous.visitAt },
      to: { executionStatus: updated.executionStatus, visitAt: updated.visitAt },
      metadata: { campaignId: updated.campaignId },
    });
  }
}
