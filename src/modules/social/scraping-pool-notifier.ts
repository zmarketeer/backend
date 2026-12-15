import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';
import { MailService } from '../../mail/mail.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { POOL_FAILURE_WORDS, type PoolAttempt } from './pool-resolver.js';

/**
 * Tells the admins when a pool stops being able to answer, and again when it can.
 *
 * The rule is the one the backup watch uses: the change is the news, not the state. A pool that has been
 * dead for three days must not have sent seventy-two emails, so the last state is read from the journal
 * row that announced it, and a row is written only when the state differs. Recovery is announced for the
 * same reason a failure is: a bell that only ever rings one way trains people to ignore it.
 *
 * Recipients are resolved at send time, never stored on the pool. An admin added tomorrow hears about a
 * pool that is down today, which is the behaviour a stored list cannot give.
 *
 * Both surfaces use what already exists: the notification journal for in-platform, the mail service for
 * email. There is no second delivery mechanism and no table of its own - the journal row is the record of
 * what was last said, and that is what the next check compares against.
 */
@Injectable()
export class ScrapingPoolNotifier {
  private readonly logger = new Logger(ScrapingPoolNotifier.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    @Optional() private readonly notifications?: NotificationsService,
    @Optional() private readonly mail?: MailService,
  ) {}

  /**
   * Records what a pool just did, and announces it only if that is a change.
   *
   * Called with the pools a failed job tried and with the pool that answered a successful one. A pool is
   * identified by name; an unknown name is ignored rather than announced, because a name that is not a
   * pool is a configuration mistake and not an outage.
   */
  async observeFailures(attempts: PoolAttempt[]): Promise<void> {
    for (const attempt of attempts) {
      // A pool with no account is the outage. A pool that is switched off, or whose name does not exist,
      // is somebody's decision or typo, and announcing it as an outage would cry wolf.
      if (attempt.code !== 'ALL_RESTING' && attempt.code !== 'ALL_AT_CEILING' && attempt.code !== 'NO_ACCOUNT' && attempt.code !== 'CREDENTIAL_UNREADABLE') continue;
      await this.announce(attempt.pool, 'failing', `${POOL_FAILURE_WORDS[attempt.code]}: ${attempt.detail}`);
    }
  }

  async observeRecovery(poolName: string): Promise<void> {
    await this.announce(poolName, 'ok', null);
  }

  private async announce(poolName: string, state: 'failing' | 'ok', detail: string | null): Promise<void> {
    const [pool] = await this.db.select().from(schema.scrapingPools).where(eq(schema.scrapingPools.name, poolName));
    if (!pool) return;
    const [last] = await this.db
      .select({ status: schema.notifications.status, createdAt: schema.notifications.createdAt })
      .from(schema.notifications)
      .where(and(eq(schema.notifications.subjectType, 'scraping_pool'), eq(schema.notifications.subjectId, pool.id), eq(schema.notifications.category, 'system')))
      .orderBy(desc(schema.notifications.createdAt))
      .limit(1);
    const lastState = last ? (last.status === 'requires_action' ? 'failing' : 'ok') : 'ok';
    if (lastState === state) return;

    const admins = await this.db
      .select({ id: schema.users.id, email: schema.users.email, fullName: schema.users.fullName })
      .from(schema.users)
      .where(and(eq(schema.users.role, 'PLATFORM_ADMIN'), eq(schema.users.isActive, true)));
    if (admins.length === 0) return;

    const title = state === 'failing' ? `مجموعة السحب «${pool.name}» واقفة` : `مجموعة السحب «${pool.name}» رجعت`;
    const body = state === 'failing'
      ? `مفيش حساب شغال في المجموعة دلوقتي (${detail ?? 'بدون تفاصيل'}). الشغل اللي بيستخدمها هيفشل باسمها لحد ما حساب يرجع.`
      : 'فيه حساب شغال تاني، والشغل اللي بيستخدم المجموعة رجع يمشي.';
    const rows = admins.map((admin) => ({
      userId: admin.id,
      category: 'system' as const,
      title,
      body,
      bodyParams: { pool: pool.name },
      subjectType: 'scraping_pool',
      subjectId: pool.id,
      subjectNames: {},
      actorKind: 'system' as const,
      status: (state === 'failing' ? 'requires_action' : 'none') as 'requires_action' | 'none',
      statusLabel: state === 'failing' ? 'واقفة' : 'رجعت',
      actionLabel: 'فتح مجموعات السحب',
      actionKind: 'primary' as const,
      actionTarget: '/scraping-pools',
      icon: 'alert',
    }));
    try {
      if (this.notifications) await this.notifications.write(this.db, rows);
      else await this.db.insert(schema.notifications).values(rows);
    } catch (error) {
      // The notification is not the business event: a failed write must not fail a sweep that already
      // decided what to do. It is logged so the gap is visible.
      this.logger.error(`pool notice for ${pool.name} was not written: ${(error as Error).message}`);
    }
    if (this.mail) {
      for (const admin of admins) {
        await this.mail.send({ to: admin.email, subject: title, text: body });
      }
    }
    this.logger.log(`pool ${pool.name} announced as ${state}`);
  }
}
