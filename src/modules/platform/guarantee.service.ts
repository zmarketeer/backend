import { Inject, Injectable } from '@nestjs/common';
import { asc, desc, eq } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';
import type { Executor } from '../notifications/notifications.service.js';

/**
 * The value the guarantee period starts at, and the answer when the history is somehow empty. Kept here
 * as one named constant: the migration seeds the same number, so a deploy changes nobody's behaviour.
 */
export const GUARANTEE_PERIOD_SEED_HOURS = 72;

/**
 * The hours that were in force at an instant.
 *
 * The history is read as of the moment being asked about, never as of now: that is what makes a change
 * apply from the moment it is made instead of rewriting lines that were already released. An instant
 * before the first record takes the first record's value, so an old line still gets an answer.
 */
export const hoursInForceAt = (periods: { effectiveFrom: Date; hours: number }[], at: Date): number => {
  let hours = periods[0]?.hours ?? GUARANTEE_PERIOD_SEED_HOURS;
  for (const period of periods) {
    if (period.effectiveFrom.getTime() > at.getTime()) break;
    hours = period.hours;
  }
  return hours;
};

/**
 * The guarantee period, as an append-only history. A change is a new row, so the value that applied to a
 * line's campaign end is still readable when the line is released.
 */
@Injectable()
export class GuaranteeService {
  constructor(@Inject(DB) private readonly db: Db) {}

  /** The whole history, oldest first. Small by nature: one row per change, not one per line. */
  async periods(exec: Executor = this.db) {
    return exec
      .select({ effectiveFrom: schema.guaranteePeriods.effectiveFrom, hours: schema.guaranteePeriods.hours })
      .from(schema.guaranteePeriods)
      .orderBy(asc(schema.guaranteePeriods.effectiveFrom));
  }

  /** What the console's card reads: the value now, and the last change to it, if there was one. */
  async read() {
    const [latest] = await this.db
      .select({
        hours: schema.guaranteePeriods.hours,
        effectiveFrom: schema.guaranteePeriods.effectiveFrom,
        changedByUserId: schema.guaranteePeriods.changedByUserId,
      })
      .from(schema.guaranteePeriods)
      .orderBy(desc(schema.guaranteePeriods.effectiveFrom))
      .limit(1);
    if (!latest) return { hours: GUARANTEE_PERIOD_SEED_HOURS, updatedAt: null, updatedBy: null };
    if (!latest.changedByUserId) return { hours: latest.hours, updatedAt: null, updatedBy: null };
    const [author] = await this.db
      .select({ id: schema.users.id, name: schema.users.fullName })
      .from(schema.users)
      .where(eq(schema.users.id, latest.changedByUserId));
    return {
      hours: latest.hours,
      updatedAt: latest.effectiveFrom,
      updatedBy: author ? { id: author.id, name: author.name } : null,
    };
  }

  /**
   * A change, effective now. Nothing is edited and nothing is deleted: a line already released keeps the
   * value that was in force at its campaign's end, so this can neither freeze her money nor release it.
   */
  async set(hours: number, userId: string) {
    await this.db.insert(schema.guaranteePeriods).values({ hours, effectiveFrom: new Date(), changedByUserId: userId });
    return this.read();
  }
}
