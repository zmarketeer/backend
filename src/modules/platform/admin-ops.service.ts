import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { withInstants } from '../../common/instant.js';
import { hashPassword } from '../../common/password.js';
import { DB, schema, type Db } from '../../db/db.js';
import { startOfMonthInOperatingZone, startOfNextMonthInOperatingZone } from '../../common/local-day.js';
import { ALL_PERMISSIONS, PERMISSION_SCOPE, defaultPermissionsFor, type Permission } from '../../common/permissions.js';
import { recordAudit } from './audit.service.js';
import { WORKER_SCHEDULES } from '../../worker/queue-plan.js';

const rows = <T>(result: unknown): T[] => (((result as { rows?: T[] }).rows ?? result) as T[]);

/**
 * One activation decision, written to both columns.
 *
 * The console's screen draws three states (live, pilot, draft) and the platform gates every reader on a boolean,
 * so a write names both: DRAFT is off, ACTIVE and PILOT are on. A caller that still speaks only the boolean -
 * anything written before the screen grew its third choice - gets ACTIVE or DRAFT, because the boolean cannot say
 * PILOT; the screen sends `launchState` and keeps a pilot a pilot.
 *
 * Done here rather than in the route so no second caller can set one column and leave the other contradicting it.
 */
function withLaunch<T extends { campaignsEnabled?: boolean; launchState?: 'ACTIVE' | 'PILOT' | 'DRAFT' }>(body: T): T {
  if (body.launchState) return { ...body, campaignsEnabled: body.launchState !== 'DRAFT' };
  if (body.campaignsEnabled !== undefined) return { ...body, launchState: body.campaignsEnabled ? 'ACTIVE' : 'DRAFT' };
  return body;
}

@Injectable()
export class AdminOpsService {
  constructor(@Inject(DB) private readonly db: Db) {}

  /**
   * The workers this deployment schedules, with what can honestly be said about each.
   *
   * `state` is `SCHEDULED` for every row because that is what the plan says: the queue is registered by the worker
   * process on boot. It is deliberately not `RUNNING` - nobody reads the consumer's liveness, and a green dot on a
   * process that has crashed is worse than no dot. `conditionalOn` names the switch a queue only starts under, so a
   * screen can draw "not started here" instead of "missing".
   *
   * `lastRunAt` comes from the trace each job already leaves: the expiry sweep writes an audit row per invitation it
   * expires, the metrics job writes snapshot rows. The no-show sweep and the social sweep leave none, and both say
   * `NOT_RECORDED` rather than borrowing a neighbouring worker's time.
   */
  /**
   * The money the console's dashboard and reports draw, over a stated period.
   *
   * Three figures, and each one is a fact the platform already stores rather than arithmetic over campaign budgets:
   *
   * - **GMV** is what the influencers were owed on settlements agreed in the window, voided rows excluded. It is the
   *   value that moved through the platform, which is what the tile means; a sum of budgets would be what brands
   *   hoped to spend.
   * - **Collected** is what brands actually paid on receipts approved in the window.
   * - **Fees** is the service fee on those approved receipts - the platform's revenue as it is charged today.
   *
   * The commission question is deliberately not answered here. A fee derived any other way - a percentage of the
   * campaign value after settlement, a flat amount per participant - is a decision that has not been made, so the
   * payload names the basis it used (`RECEIPT_FEE`) and points at the open card rather than inventing a second
   * derivation beside the one that is actually charged.
   *
   * Every figure is per currency: the platform prices in two, and adding them would be inventing an exchange rate.
   */
  async moneyReport(from: Date, to: Date) {
    const settled = rows<{ currency: string; amount: number; rows: number }>(
      await this.db.execute(sql`
        select currency, sum(amount)::int as amount, count(*)::int as rows
        from ${schema.settlements}
        where status <> 'VOID' and agreed_at >= ${from} and agreed_at < ${to}
        group by currency
        order by currency
      `),
    );
    // Counted by `reviewed_at`: the moment the receipt became APPROVED, written in the same update as the status.
    // `submitted_at` is the first timestamp on the row and would move money between periods depending on when an
    // admin got round to reviewing - the one thing a money report must not do. `verified_at` is a different act
    // (a person confirming the transfer landed, which approval refuses until it is set), so bucketing by it would
    // put the figure in the period it was checked rather than the period it was approved. The label says
    // collected, so the column is the event the label names.
    const paid = rows<{ currency: string; collected: number; fees: number; receipts: number }>(
      await this.db.execute(sql`
        select currency,
               sum(amount)::int as collected,
               coalesce(sum(service_fee), 0)::int as fees,
               count(*)::int as receipts
        from ${schema.campaignPayments}
        where status = 'APPROVED' and reviewed_at >= ${from} and reviewed_at < ${to}
        group by currency
        order by currency
      `),
    );
    const currencies = new Set([...settled.map((row) => row.currency), ...paid.map((row) => row.currency)]);
    return {
      from: from.toISOString(),
      to: to.toISOString(),
      commissionBasis: 'RECEIPT_FEE' as const,
      /** The commission a different way is undecided; the card that holds the question. */
      commissionUndecidedIn: '#528',
      items: [...currencies].sort().map((currency) => {
        const s = settled.find((row) => row.currency === currency);
        const p = paid.find((row) => row.currency === currency);
        return {
          currency,
          gmv: s?.amount ?? 0,
          settlements: s?.rows ?? 0,
          collected: p?.collected ?? 0,
          fees: p?.fees ?? 0,
          receipts: p?.receipts ?? 0,
        };
      }),
    };
  }

  async workers() {
    const [{ expiredAt } = { expiredAt: null as Date | null }] = await this.db
      .select({ expiredAt: sql<Date | null>`max(${schema.auditEvents.createdAt})` })
      .from(schema.auditEvents)
      .where(eq(schema.auditEvents.action, 'INVITATION_EXPIRED'));
    // The profile read writes a row per account per day and no timestamp, so its last run is the last day it wrote:
    // a date, which is exactly what the job records and no more precision than that.
    const [{ snapshotDay } = { snapshotDay: null as string | null }] = await this.db
      .select({ snapshotDay: sql<string | null>`max(${schema.metricSnapshots.day})` })
      .from(schema.metricSnapshots);
    // The worker's own dated row, written on every run including one that found nothing to do. It wins over a
    // trace of what the run did: a snapshot day or an expired invitation proves the run did something, and a run
    // that did nothing is exactly the case a screen could not previously date.
    const runRows = await this.db
      .select({ worker: schema.workerRunLog.worker, at: sql<Date | null>`max(${schema.workerRunLog.finishedAt})` })
      .from(schema.workerRunLog)
      .groupBy(schema.workerRunLog.worker);
    const lastRun = new Map<string, string>(
      runRows.map((row) => [row.worker, row.at instanceof Date ? row.at.toISOString() : String(row.at)]),
    );
    const trace: Record<string, { at: string | null; source: 'WORKER_RUN' | 'AUDIT_INVITATION_EXPIRED' | 'METRIC_SNAPSHOTS' | 'NOT_RECORDED' }> = {
      'profile-sync': { at: snapshotDay, source: 'METRIC_SNAPSHOTS' },
      // `max()` comes back as whatever the driver answers for that column type - an instant or the text of one - so
      // both are printed the same way rather than assumed.
      'invitation-expiry': { at: expiredAt ? (expiredAt instanceof Date ? expiredAt.toISOString() : String(expiredAt)) : null, source: 'AUDIT_INVITATION_EXPIRED' },
      'no-show-sweep': { at: null, source: 'NOT_RECORDED' },
      'coverage-sync': { at: null, source: 'NOT_RECORDED' },
      'social-sweep': { at: null, source: 'NOT_RECORDED' },
    };
    return {
      items: WORKER_SCHEDULES.map((worker) => {
        const recorded = lastRun.get(worker.name);
        const found = recorded
          ? { at: recorded, source: 'WORKER_RUN' as const }
          : (trace[worker.name] ?? { at: null, source: 'NOT_RECORDED' as const });
        return {
          id: worker.name,
          queue: worker.name,
          everyMs: worker.every,
          state: 'SCHEDULED' as const,
          conditionalOn: worker.conditionalOn ?? null,
          lastRunAt: found.at,
          lastRunSource: found.at ? found.source : 'NOT_RECORDED',
        };
      }),
    };
  }

  async userDevices(userId: string) {
    const [user] = await this.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.id, userId));
    if (!user) throw new NotFoundException('User not found');
    const deviceRows = await this.db
      .select({
        id: schema.deviceTokens.id,
        platform: schema.deviceTokens.platform,
        registeredAt: schema.deviceTokens.createdAt,
        lastSeenAt: schema.deviceTokens.lastSeenAt,
      })
      .from(schema.deviceTokens)
      .where(and(eq(schema.deviceTokens.userId, userId), isNull(schema.deviceTokens.revokedAt)))
      .orderBy(desc(schema.deviceTokens.lastSeenAt));
    return {
      userId,
      devices: deviceRows,
      note: deviceRows.length === 0 ? 'لا يوجد جهاز مسجّل لهذا الحساب، فلن يصل أي إشعار حتى يسجّل التطبيق جهازه.' : null,
    };
  }

  /**
   * What the platform's clients have been billed this month, per currency.
   *
   * Per currency and never summed: the platform has EGP and SAR clients, and adding them together would put a
   * number on the dashboard that is not money. Same source as the organization row's total spend - settlements,
   * non-void - so the tile is the sum of what the client rows show for the same period. The month is read in the
   * operating zone, because at 00:30 Cairo on the first the UTC month is still the last one.
   */
  async monthlySpend(now: Date = new Date()) {
    const from = startOfMonthInOperatingZone(now);
    const until = startOfNextMonthInOperatingZone(now);
    return rows<{ currency: string; amount: number; paid: number }>(
      await this.db.execute(sql`
        select currency, coalesce(sum(amount), 0)::int as amount, coalesce(sum(paid_amount), 0)::int as paid
        from settlements
        where status <> 'VOID' and created_at >= ${from} and created_at < ${until}
        group by currency
        order by amount desc, currency
      `),
    );
  }

  async stats() {
    const [row] = rows<Record<string, number>>(
      await this.db.execute(sql`
        select
          (select count(*)::int from organizations) as organizations,
          (select count(*)::int from brands) as brands,
          (select count(*)::int from branches where is_active) as active_branches,
          (select count(*)::int from influencers) as influencers,
          (select count(*)::int from influencers where is_verified) as verified_influencers,
          (select count(*)::int from influencers where license_status = 'VERIFIED') as licensed_influencers,
          (select count(*)::int from campaigns where status = 'ACTIVE') as active_campaigns,
          (select count(*)::int from invitations) as invitations,
          (select count(*)::int from coverages where status = 'PENDING') as pending_coverages,
          (select count(*)::int from influencers where approval_status = 'PENDING') as pending_influencers,
          (select count(*)::int from verification_requests where status = 'PENDING') as pending_verifications
      `),
    );
    // The tile is money, so it is read per currency and never added up across them. A third currency appearing
    // is one more entry in this list and nothing else changes - there is no FX in this product and none is
    // implied by a total that mixes currencies.
    return { ...row, monthlySpend: await this.monthlySpend() };
  }

  async reportsSummary() {
    const [row] = rows<{ completedCampaigns: number; sent: number; accepted: number }>(
      await this.db.execute(sql`
        select
          (select count(*)::int from campaigns where status = 'COMPLETED') as "completedCampaigns",
          (select count(*)::int from invitations) as sent,
          (select count(*)::int from invitations where status in (
            'ACCEPTED', 'PRICED', 'VISIT_BOOKED', 'CHECKED_IN', 'CONTENT_SUBMITTED', 'PUBLISHED', 'COMPLETED'
          )) as accepted
      `),
    );
    return { completedCampaigns: row.completedCampaigns, invitations: { sent: row.sent, accepted: row.accepted } };
  }

  async staff(query: { page: number; pageSize: number }) {
    const [{ total }] = rows<{ total: number }>(
      await this.db.execute(sql`select count(*)::int as total from users where role = 'PLATFORM_ADMIN'`),
    );
    const items = rows(
      await this.db.execute(sql`
        select u.id, u.full_name as "fullName", u.email, u.role, u.is_active as "isActive",
          u.permissions, u.created_at as "createdAt",
          (select max(rt.created_at) from refresh_tokens rt where rt.user_id = u.id) as "lastSessionAt"
        from users u
        where u.role = 'PLATFORM_ADMIN'
        order by u.created_at asc, u.id
        limit ${query.pageSize} offset ${(query.page - 1) * query.pageSize}
      `),
    );
    return {
      items: items.map((row) => withInstants(row as Record<string, unknown>, ['createdAt', 'lastSessionAt'])),
      page: query.page,
      pageSize: query.pageSize,
      total,
    };
  }

  /**
   * A staff account, created from the console.
   *
   * The row needs a password hash and nobody knows a password for a person who has not chosen one, so it is
   * created with a random one and the account is reachable only through the password-reset flow. No invite is
   * sent: there is no approved outbound email path, and a route that claims to have invited someone would be
   * the same kind of untruth as an invitation that carries no amount. `isActive` is the console's own switch
   * for نشط and بانتظار التفعيل, and it is stored exactly as it is sent.
   */
  async createStaff(body: { fullName: string; email: string; role: 'PLATFORM_ADMIN' | 'ORG_OWNER' | 'BRAND_MANAGER' | 'BRANCH_STAFF' | 'INFLUENCER'; isActive: boolean }) {
    const email = body.email.trim().toLowerCase();
    const [existing] = await this.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, email));
    if (existing) {
      throw new ConflictException({ code: 'STAFF_EMAIL_TAKEN', message: `${email} already has an account`, email });
    }
    // A random password nobody holds: the account cannot be signed into until its owner resets it.
    const [row] = await this.db
      .insert(schema.users)
      .values({
        email,
        fullName: body.fullName.trim(),
        role: body.role,
        isActive: body.isActive,
        // What this role may do from its first minute. Branch staff start with the branch-scoped codes; every
        // other role starts with none, which is what it started with before.
        permissions: defaultPermissionsFor(body.role),
        passwordHash: await hashPassword(crypto.randomUUID() + crypto.randomUUID()),
      })
      .returning();
    return {
      id: row.id,
      fullName: row.fullName,
      email: row.email,
      role: row.role,
      isActive: row.isActive,
      createdAt: row.createdAt,
      lastSessionAt: null,
    };
  }

  async pushDeliveries(query: { page: number; pageSize: number; status?: 'SENT' | 'FAILED' | 'SKIPPED' }) {
    const status = query.status ?? null;
    const result = rows<Record<string, unknown>>(
      await this.db.execute(sql`
        select d.id, d.created_at as "createdAt", d.status, d.platform,
          d.error_code as "errorCode", d.error_message as "errorMessage",
          d.provider_message_id as "providerMessageId", d.notification_id as "notificationId",
          n.title as "notificationTitle", n.category as "notificationCategory",
          u.email as "userEmail",
          right(t.token, 6) as "tokenTail",
          count(*) over () as "total"
        from push_deliveries d
        left join notifications n on n.id = d.notification_id
        left join users u on u.id = d.user_id
        left join device_tokens t on t.id = d.device_id
        where (${status}::text is null or d.status = ${status}::push_delivery_status)
        order by d.created_at desc, d.id
        limit ${query.pageSize} offset ${(query.page - 1) * query.pageSize}
      `),
    );
    const total = Number(result[0]?.total ?? 0);
    return {
      items: result.map(({ total: _t, ...rest }) => withInstants(rest, ['createdAt'])),
      total,
      page: query.page,
      pageSize: query.pageSize,
    };
  }

  /**
   * What a person may reach, set per person.
   *
   * The column has existed since migration 0096 and nothing could write it, so the model was real and the
   * capability was not: granting a permission meant a migration or a hand-written update. This is the write, and
   * it is deliberately narrow - it replaces the list with exactly what was sent, so a screen shows the truth
   * rather than a diff, and it refuses two things:
   *
   * - an unknown code, because a permission string typed in two places is a typo waiting to become a silent hole;
   * - changing your own list, because a person who can grant permissions must not be able to grant themselves one.
   *
   * Every change writes an audit row carrying the list before and after, so "who could read the platform's
   * conversations last Tuesday" is answerable from the trail and not from memory.
   *
   * It also stamps `permissions_set_at`, because the list alone cannot say whether anybody decided. Revoking every
   * code from an account that held none leaves `{}` either way, so the row would read "nobody ever set this" about
   * an account somebody just emptied on purpose. The stamp is written whenever the call records a decision - which
   * includes the case where the list did not move but no decision had been recorded yet.
   */
  async setPermissions(id: string, permissions: Permission[], actorUserId: string) {
    if (id === actorUserId) {
      throw new BadRequestException('لا يمكنك تغيير صلاحياتك أنت. اطلب من مدير آخر أن يغيّرها.');
    }
    const [target] = rows<{ id: string; permissions: string[]; permissionsSetAt: Date | null }>(
      await this.db.execute(
        sql`select id, permissions, permissions_set_at as "permissionsSetAt" from users where id = ${id}::uuid`,
      ),
    );
    if (!target) throw new NotFoundException('User not found');

    const before = [...(target.permissions ?? [])].sort();
    const after = [...new Set(permissions)].sort();
    const unchanged = before.join(',') === after.join(',');
    // Nothing moved and a decision is already on the row: a repeat of the same call is not a second decision, so it
    // writes nothing and does not churn the stamp. Nothing moved and nothing was ever recorded: the caller has just
    // decided that this account may reach nothing, and that is a decision even though the array looks the same.
    if (unchanged && target.permissionsSetAt) return { id: target.id, permissions: after };

    await this.db
      .update(schema.users)
      .set({ permissions: after, permissionsSetAt: new Date(), updatedAt: new Date() })
      .where(eq(schema.users.id, id));
    await recordAudit(this.db, {
      scope: 'PLATFORM',
      actorUserId,
      action: 'user.permissions.changed',
      subjectKind: 'USER',
      subjectId: target.id,
      from: before,
      to: after,
      metadata: {
        granted: after.filter((code) => !before.includes(code)),
        revoked: before.filter((code) => !(after as string[]).includes(code)),
      },
    });
    return { id: target.id, permissions: after };
  }

  /** Every permission this platform defines, so a screen lists what exists rather than what it remembers. */
  permissionCatalogue() {
    return { permissions: ALL_PERMISSIONS.map((code) => ({ code, scope: PERMISSION_SCOPE[code] })) };
  }

  async suspendStaff(id: string, actorUserId: string) {
    const target = await this.requireStaffTarget(id);
    if (target.id === actorUserId) {
      throw new BadRequestException('لا يمكنك إيقاف حسابك أنت. اطلب من مدير آخر أن يوقفه.');
    }
    const [{ count }] = rows<{ count: number }>(
      await this.db.execute(sql`select count(*)::int as count from users where role = 'PLATFORM_ADMIN' and is_active`),
    );
    if (count <= 1) {
      throw new BadRequestException('لا يمكن إيقاف آخر حساب إدارة نشط. أضف مديراً آخر أولاً.');
    }
    return this.applyStaffActiveState(target, false, actorUserId);
  }

  async restoreStaff(id: string, actorUserId: string) {
    const target = await this.requireStaffTarget(id);
    return this.applyStaffActiveState(target, true, actorUserId);
  }

  /**
   * A password set for a staff account from the console.
   *
   * A staff account is created with a password nobody holds, and its owner was meant to reach it through the reset
   * flow - which needs an email this platform has no approved path to send. So a new hire had no way in at all:
   * the console could create the row and nothing could hand the person a credential. This is that write, and it
   * is deliberately narrow:
   *
   * - the target has to be a platform admin. A route that sets any account's password is a way into every account
   *   on the platform, not a staff screen, so a brand manager's or an influencer's id is refused as not found.
   * - the floor on the password is the one signup and the reset link use, so there is one rule and not two.
   * - the answer carries the server's own clock for the write, so a screen can say "set now" without trusting the
   *   clock of the machine that asked.
   * - the audit row records who set whose password, and nothing about the password itself: no length, no prefix,
   *   no hash. A trail that describes a credential is a trail that leaks one.
   *
   * The `users` trigger bumps `session_epoch` on any password write, so every session the target had is ended
   * rather than left running under the credential that just changed.
   */
  async setStaffPassword(id: string, password: string, actorUserId: string) {
    const target = await this.requireStaffTarget(id);
    const passwordHash = await hashPassword(password);
    const setAt = new Date();
    await this.db
      .update(schema.users)
      .set({ passwordHash, updatedAt: setAt })
      .where(eq(schema.users.id, target.id));
    await recordAudit(this.db, {
      scope: 'PLATFORM',
      actorUserId,
      actorKind: 'USER',
      action: 'STAFF_PASSWORD_SET',
      subjectKind: 'USER',
      subjectId: target.id,
    });
    return { id: target.id, passwordSetAt: setAt };
  }

  private async requireStaffTarget(id: string) {
    const [target] = rows<{ id: string; role: string; isActive: boolean }>(
      await this.db.execute(sql`select id, role, is_active as "isActive" from users where id = ${id}::uuid`),
    );
    if (!target || target.role !== 'PLATFORM_ADMIN') throw new NotFoundException('Staff account not found');
    return target;
  }

  private async applyStaffActiveState(target: { id: string; isActive: boolean }, isActive: boolean, actorUserId: string) {
    if (target.isActive === isActive) return { id: target.id, isActive };
    await this.db.execute(sql`update users set is_active = ${isActive}, updated_at = now() where id = ${target.id}::uuid`);
    await recordAudit(this.db, {
      scope: 'PLATFORM',
      actorUserId,
      actorKind: 'USER',
      action: isActive ? 'STAFF_RESTORED' : 'STAFF_SUSPENDED',
      subjectKind: 'USER',
      subjectId: target.id,
      from: { isActive: target.isActive },
      to: { isActive },
    });
    return { id: target.id, isActive };
  }

  /**
   * A new country. The code is the identity: a second row with the same code is refused rather than
   * overwriting the first, because overwriting would silently rewrite every campaign and rate that keys on it.
   */
  async createCountry(body: typeof schema.countries.$inferInsert) {
    const [existing] = await this.db.select({ code: schema.countries.code }).from(schema.countries).where(eq(schema.countries.code, body.code));
    if (existing) {
      throw new ConflictException({ code: 'COUNTRY_EXISTS', message: `${body.code} already exists`, countryCode: body.code });
    }
    const [row] = await this.db.insert(schema.countries).values(withLaunch(body)).returning();
    return row;
  }

  async updateCountry(code: string, body: Partial<typeof schema.countries.$inferInsert>) {
    body = withLaunch(body);
    if (Object.keys(body).length === 0) throw new BadRequestException('Nothing to update');
    const [row] = await this.db
      .update(schema.countries)
      .set(body)
      .where(eq(schema.countries.code, code.toUpperCase()))
      .returning();
    if (!row) throw new BadRequestException('Unknown country');
    return row;
  }
}
