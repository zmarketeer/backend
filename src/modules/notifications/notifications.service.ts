import { Inject, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { and, count, desc, eq, gte, ilike, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';
import { SettingsService } from '../platform/settings.service.js';
import { PushService } from '../push/push.service.js';
import { NotificationPreferencesService } from './notification-preferences.service.js';
import { MailService } from '../../mail/mail.service.js';

export type NotificationRow = typeof schema.notifications.$inferInsert;
/** A journal row that is written, with the id push needs to record its delivery against. */
export type StagedPush = { notificationId: string; row: NotificationRow };
type DbTx = Parameters<Parameters<Db['transaction']>[0]>[0];
/** Either the pool or the transaction that is committing the event the row is about. */
export type Executor = Db | DbTx;

/**
 * What each surface keeps. The portal's journal is the default: ninety days or the newest hundred
 * rows, whichever cuts first. The admin journal does NOT share the portal's numbers by default and
 * the two are never merged: the notification centre is a stream and the admin's سجل النشاط (Audit)
 * is the record. The admin journal showing 90 days does not mean the audit trail forgets, they are
 * different tables with different promises.
 */
/**
 * What the stream keeps when nothing else says: the shipped defaults, and the fallback for a service
 * built by hand (the worker) that has no settings reader behind it. The live numbers are the
 * `notifications` setting, read per call.
 */
export const NOTIFICATION_RETENTION = { days: 90, newest: 100 } as const;

export type NotificationListQuery = {
  category?: (typeof schema.notificationCategory.enumValues)[number];
  /**
   * A chip can span categories (البراندات والتغطيات is campaigns + coverages), and a chip's rows and
   * its total have to come from one filter: two paged requests merged on the client lie the moment
   * either member hits its cap. Members are read as one filter here.
   */
  categories?: (typeof schema.notificationCategory.enumValues)[number][];
  from?: Date;
  to?: Date;
  search?: string;
  unreadOnly?: boolean;
  /** One-based page inside the kept window. Omitted means the first page of the whole window. */
  page?: number;
  pageSize?: number;
};

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    // Optional because the worker builds this service by hand and a test wants the journal without
    // a push path behind it. A deployment with no FCM credentials has the same shape.
    @Optional() @Inject(PushService) private readonly pushService?: PushService,
    // Optional for the same reason push is: the worker builds this by hand and only writes rows. Without it every
    // row is sent, which is today's behaviour and the documented fallback.
    @Optional() @Inject(NotificationPreferencesService) private readonly preferences?: NotificationPreferencesService,
    // Optional for the same reason push is: the worker builds this by hand and only writes rows.
    @Optional() @Inject(SettingsService) private readonly settings?: SettingsService,
    // Optional for the same reason: a deployment with no mail relay has no email channel, and the matrix's email
    // column then answers with its stored value and sends nothing.
    @Optional() @Inject(MailService) private readonly mail?: MailService,
  ) {}

  /**
   * The window the stream keeps, read at the moment it is needed. A service without a settings reader
   * falls back to the shipped defaults rather than to a number invented here.
   */
  private async retention(): Promise<{ days: number; newest: number }> {
    if (!this.settings) return NOTIFICATION_RETENTION;
    const { retentionDays, newest } = await this.settings.get('notifications');
    return { days: retentionDays, newest };
  }

  /**
   * Write one row per recipient, inside the transaction that commits the event. Never call this in a
   * second pass: an event that committed without its notification is a bell that lies about what
   * happened, and the fix afterwards is a manual reconciliation nobody does.
   */
  async write(exec: Executor, rows: NotificationRow[]) {
    if (rows.length === 0) return [] as { id: string }[];
    // The ids come back because the push that follows is about these exact rows: a delivery record
    // that cannot name its notification is a record nobody can reconcile.
    return exec.insert(schema.notifications).values(rows).returning({ id: schema.notifications.id });
  }

  /**
   * Write the journal rows and hand back what push still owes.
   *
   * Best effort on purpose: the business event has already committed by the time a caller gets here,
   * so a failed notification write must not turn a completed decline into a 500. A lost row is a gap
   * somebody can see; a rolled-back invitation is a lie about what happened.
   *
   * Separate from `push` because a row written inside a transaction is invisible to the pool until
   * that transaction commits. A push fired before the commit references a notification id no other
   * connection can see, so its delivery row cannot be written, and a transaction that then rolls back
   * has already buzzed a phone about something that never happened. Callers inside a transaction
   * stage here and push after their commit; callers outside one use `emit`, which does both.
   */
  async stage(exec: Executor, rows: NotificationRow[]): Promise<StagedPush[]> {
    if (rows.length === 0) return [];
    let written: { id: string }[];
    try {
      written = await this.write(exec, rows);
    } catch (err) {
      // A stable marker plus the rows' identity so a failed notification write is observable in logs.
      const ids = rows.map((r) => `${r.subjectType}:${r.subjectId ?? '-'}->${r.userId}`).join(',');
      this.logger.error(`NOTIFICATION_WRITE_FAILED ${ids} :: ${(err as Error).message}`);
      return [];
    }
    return written.map((row, index) => ({ notificationId: row.id, row: rows[index] })).filter((pair) => pair.row);
  }

  /**
   * The lock-screen copy of rows that are already committed, and only those.
   *
   * Called after the transaction commits, never inside it, for the two reasons in `stage`. dispatch
   * never throws: a push that failed is a delivery row, not a failed decline.
   */
  async push(staged: StagedPush[]) {
    if (staged.length === 0) return;
    if (!this.pushService) return;

    // The matrix is read here, at dispatch, and not carried from staging: the switch may have been turned off
    // between the event committing and this call, and the later answer is the one that decides what a phone does.
    // A row that cannot name its event is sent - today's behaviour - because a missing mapping must not become a
    // silent outage.
    let allowed = staged;
    if (this.preferences) {
      const codes = [...new Set(staged.map((item) => item.row.eventCode).filter((code): code is string => Boolean(code)))];
      const answers = await this.preferences.enabledFor(codes, 'push');
      allowed = [];
      const suppressed: StagedPush[] = [];
      for (const item of staged) {
        const code = item.row.eventCode ?? null;
        if (!code || answers.get(code) === true) allowed.push(item);
        else suppressed.push(item);
      }
      if (suppressed.length > 0) {
        const stopped = [...new Set(suppressed.map((item) => item.row.eventCode))].join(', ');
        // Kept and marked, never dropped: the difference between "we never tried" and "we decided not to" is the
        // whole value of the record. The mark is final - dispatch never revisits a notification that has one.
        await this.pushService.recordSuppressed(suppressed, 'PREFERENCE_OFF', `push is off for ${stopped}`);
      }
    }
    await this.pushService.dispatch(allowed);
  }

  /**
   * The email leg of the matrix, for the rows whose event has it switched on.
   *
   * The same rule as push, read at dispatch rather than carried from staging, and for the same reason: the switch
   * may have been turned off in between. Two differences from push, both because email is not a device:
   *
   * - The address is the person's own, read here rather than carried on the row, so a changed address is used
   *   rather than the one that was current when the event happened.
   * - Every attempt is recorded, including the ones that never left: no address, a relay that refused, and a
   *   switch that is off. `notification_emails` keeps the three apart, because "we decided not to" and "we never
   *   tried" are different facts and a person reading the record needs the difference.
   *
   * Never throws. An email that failed is a row, not a failed decline.
   */
  async email(staged: StagedPush[]) {
    if (staged.length === 0) return;
    if (!this.mail) return;
    const rows = staged.map((item) => item.row).filter((row) => Boolean(row?.userId));
    if (rows.length === 0) return;
    const codes = [...new Set(rows.map((row) => row.eventCode).filter((code): code is string => Boolean(code)))];
    const answers = this.preferences ? await this.preferences.enabledFor(codes, 'email') : new Map<string, boolean>();
    const people = await this.db
      .select({ id: schema.users.id, email: schema.users.email })
      .from(schema.users)
      .where(inArray(schema.users.id, [...new Set(rows.map((row) => row.userId))]));
    const byId = new Map(people.map((person) => [person.id, person.email]));
    const records: { notificationId: string | null; userId: string; toAddress: string; status: string; errorCode: string | null; errorMessage: string | null }[] = [];
    for (const item of staged) {
      const row = item.row;
      if (!row?.userId) continue;
      const address = byId.get(row.userId) ?? '';
      // A row that cannot name its event is NOT sent on email: push sends it because a missing mapping must not
      // become a silent outage on a phone, but email is the channel with no defaults on, so an unnamed event here
      // is a gap in the catalogue rather than an alert somebody is waiting for.
      const enabled = Boolean(row.eventCode) && answers.get(row.eventCode!) === true;
      if (!enabled) {
        records.push({
          notificationId: item.notificationId ?? null,
          userId: row.userId,
          toAddress: address,
          status: 'SKIPPED',
          errorCode: 'PREFERENCE_OFF',
          errorMessage: `email is off for ${row.eventCode ?? 'an event with no code'}`,
        });
        continue;
      }
      if (!address) {
        records.push({
          notificationId: item.notificationId ?? null,
          userId: row.userId,
          toAddress: '',
          status: 'SKIPPED',
          errorCode: 'NO_ADDRESS',
          errorMessage: 'this account has no email address',
        });
        continue;
      }
      const sent = await this.mail.send({ to: address, subject: row.title, text: row.body });
      records.push({
        notificationId: item.notificationId ?? null,
        userId: row.userId,
        toAddress: address,
        status: sent ? 'SENT' : 'FAILED',
        errorCode: sent ? null : 'RELAY_REFUSED',
        errorMessage: sent ? null : 'the relay refused or the connection failed; the reason is in the mail log',
      });
    }
    if (records.length === 0) return;
    await this.db.insert(schema.notificationEmails).values(records as never);
  }

  /**
   * Both legs of the matrix, in one call.
   *
   * The name says what it does rather than "push", because a caller that only pushed would silently leave the
   * email column unhonoured - which is the defect the matrix was built to close.
   */
  async deliver(staged: StagedPush[]) {
    await this.push(staged);
    await this.email(staged);
  }

  /**
   * Write, push and email in one call, for callers that are not inside a transaction. Inside one, stage and
   * deliver after the commit instead: see `stage`.
   */
  async emit(exec: Executor, rows: NotificationRow[]) {
    await this.deliver(await this.stage(exec, rows));
  }

  /**
   * A notification to the caller's own devices, so the last leg of the push chain can be proven in
   * seconds instead of waiting for a lifecycle event to happen to that person.
   *
   * It is written to the journal like any other row, because a test that only reaches the lock screen
   * proves half the requirement: the same sentence has to be in the list when they open the app. The
   * row says it is a test in its own words, so nobody mistakes it for something that happened.
   */
  async sendTest(userId: string) {
    await this.emit(this.db, [
      {
        userId,
        category: 'system',
        title: 'إشعار تجريبي',
        body: 'لو الإشعار ده وصلك على الجهاز، يبقى الإشعارات شغالة. وهو كمان في السجل ده.',
        bodyParams: {},
        subjectType: 'test',
        subjectId: null,
        subjectNames: {},
        actorKind: 'system',
        status: 'none',
        actionLabel: 'افتح السجل',
        actionKind: 'primary',
        actionTarget: '/',
        icon: 'message',
      },
    ]);
    return { notifications: 1 };
  }

  /**
   * The journal as one page: rows, the unread total, and the per-category counts. Chips are set
   * algebra over these counts on the client; the payload never names a chip.
   */
  async list(userId: string, q: NotificationListQuery = {}) {
    const n = schema.notifications;
    const retention = await this.retention();
    const floor = new Date(Date.now() - retention.days * 86_400_000);
    // Two scopes, deliberately. The rows obey every filter the caller sent. The counts obey the period and
    // the search and nothing else: the chip row is a filter menu, and a person choosing which category to look
    // at needs to see what the other categories hold. Blanking them the moment one is selected is a dead end,
    // and a number that changes when you switch tabs is a number that was never about the feed.
    const scope = [eq(n.userId, userId), gte(n.createdAt, q.from ?? floor)];
    if (q.to) scope.push(lte(n.createdAt, q.to));
    if (q.search) {
      const like = `%${q.search}%`;
      scope.push(
        or(
          ilike(n.title, like),
          ilike(n.body, like),
          ilike(n.actorName, like),
          sql`${n.subjectNames}::text ilike ${like}`,
        )!,
      );
    }

    const where = [...scope];
    if (q.categories?.length) where.push(inArray(n.category, q.categories));
    else if (q.category) where.push(eq(n.category, q.category));
    if (q.unreadOnly) where.push(isNull(n.readAt));

    // The kept window is the ceiling on paging: past it the journal has promised to forget, so a page
    // beyond the window is empty rather than a second promise about older rows.
    const page = Math.max(1, Math.floor(q.page ?? 1));
    const pageSize = Math.min(Math.max(1, Math.floor(q.pageSize ?? retention.newest)), retention.newest);
    const offset = (page - 1) * pageSize;
    const limit = Math.max(0, Math.min(pageSize, retention.newest - offset));

    const rows = await this.db
      .select()
      .from(n)
      .where(and(...where))
      // A page boundary needs a stable order: two rows written in the same millisecond still sort the
      // same way on every request.
      .orderBy(desc(n.createdAt), desc(n.id))
      .limit(limit)
      .offset(offset);

    // The counts describe exactly what the list is showing: the same period, the same search, the same
    // category filter, and every matching row rather than this page. One response used to carry two
    // populations - chips counted over the whole kept window, unread summed from those chips, and `total`
    // counted over the filters - so a single row could say 17 and 12 at once. Now every number here comes
    // from one scope, and the chips cannot disagree with the list they sit above.
    const [scoped] = await this.db
      .select({
        total: count(),
        unread: sql<number>`count(*) filter (where ${n.readAt} is null)`.mapWith(Number),
      })
      .from(n)
      .where(and(...scope));
    const perCategory = await this.db
      .select({ category: n.category, total: count() })
      .from(n)
      .where(and(...scope))
      .groupBy(n.category);

    const counts = {
      // Every number here is over the period and the search, across all matching rows: the window decides
      // which rows are served, never how many matched.
      total: Number(scoped?.total ?? 0),
      unread: Number(scoped?.unread ?? 0),
      byCategory: Object.fromEntries(perCategory.map((row) => [row.category, Number(row.total)])),
    };
    // The list's own total is the count of rows the filters match, which is what the pager pages over, and it
    // stays capped at the kept window. Selecting a category moves this and no chip.
    const [matching] = await this.db.select({ total: count() }).from(n).where(and(...where));
    const total = Math.min(Number(matching?.total ?? 0), retention.newest);
    return { rows, unread: counts.unread, counts, total, page, pageSize };
  }

  /** One row's read state, for the toggle the console puts on each row. */
  async setRead(userId: string, id: string, read: boolean) {
    const n = schema.notifications;
    const [row] = await this.db
      .update(n)
      .set({ readAt: read ? new Date() : null })
      .where(and(eq(n.id, id), eq(n.userId, userId)))
      .returning({ id: n.id, readAt: n.readAt });
    if (!row) throw new NotFoundException('notification not found');
    return { id: row.id, read: row.readAt !== null, readAt: row.readAt };
  }

  /** Mark every unread row read, optionally only within one category. Returns how many changed. */
  async setAllRead(userId: string, category?: NotificationListQuery['category']) {
    const n = schema.notifications;
    const where = [eq(n.userId, userId), isNull(n.readAt)];
    if (category) where.push(eq(n.category, category));
    const changed = await this.db
      .update(n)
      .set({ readAt: new Date() })
      .where(and(...where))
      .returning({ id: n.id });
    return { changed: changed.length };
  }
}
