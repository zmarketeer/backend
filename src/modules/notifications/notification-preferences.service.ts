import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';
import {
  NOTIFICATION_CHANNELS,
  NOTIFICATION_EVENTS,
  notificationEvent,
  notificationPreferenceDefaults,
  type NotificationChannel,
} from './events.js';

/**
 * The stored gate, and the only place that answers "does this event travel on this channel".
 *
 * Two rules make it a gate rather than a report:
 *
 * - **Every pair is answered.** The catalogue defines the pairs; a pair with no row answers its shipped default.
 *   So a missing row is never a third state, and the screen can draw every switch without inventing one.
 * - **A suppression is final.** Once a row has been decided against, the decision is written down with the event
 *   and channel that stopped it, and nothing sends it later when the switch comes back on. A message that waited
 *   in a queue for six hours and then arrived is worse than one that never arrived: it is stale and it looks live.
 */
@Injectable()
export class NotificationPreferencesService {
  constructor(@Inject(DB) private readonly db: Db) {}

  /** Every (event, channel) pair with the answer that applies: the stored row where there is one, else the default. */
  async all(): Promise<
    { eventCode: string; channel: NotificationChannel; enabled: boolean; isDefault: boolean; labelAr: string; declaredOnly: boolean }[]
  > {
    const stored = await this.db.select().from(schema.notificationPreferences);
    const byKey = new Map(stored.map((row) => [`${row.eventCode}:${row.channel}`, row.enabled]));
    return notificationPreferenceDefaults().map((pair) => {
      const event = notificationEvent(pair.eventCode)!;
      const key = `${pair.eventCode}:${pair.channel}`;
      const held = byKey.get(key);
      return {
        eventCode: pair.eventCode,
        channel: pair.channel,
        enabled: held ?? pair.enabled,
        isDefault: held === undefined,
        labelAr: event.labelAr,
        declaredOnly: event.declaredOnly === true,
      };
    });
  }

  /**
   * The answer for one pair, read at the moment it is needed.
   *
   * Read at dispatch rather than carried from staging: the switch may have been turned off between the two, and
   * the later answer is the one that decides what a person's phone does.
   */
  async enabled(eventCode: string, channel: NotificationChannel): Promise<boolean> {
    if (!notificationEvent(eventCode)) return false;
    const [row] = await this.db
      .select({ enabled: schema.notificationPreferences.enabled })
      .from(schema.notificationPreferences)
      .where(and(eq(schema.notificationPreferences.eventCode, eventCode), eq(schema.notificationPreferences.channel, channel)));
    if (row) return row.enabled;
    return notificationPreferenceDefaults().find((pair) => pair.eventCode === eventCode && pair.channel === channel)?.enabled ?? false;
  }

  /** The answers for a set of events on one channel, in one read. Used where a batch of rows is dispatched together. */
  async enabledFor(events: string[], channel: NotificationChannel): Promise<Map<string, boolean>> {
    const wanted = new Set(events.filter((code) => notificationEvent(code)));
    const rows = await this.db.select().from(schema.notificationPreferences);
    const answers = new Map<string, boolean>();
    for (const code of wanted) {
      const row = rows.find((r) => r.eventCode === code && r.channel === channel);
      answers.set(
        code,
        row?.enabled ?? notificationPreferenceDefaults().find((p) => p.eventCode === code && p.channel === channel)?.enabled ?? false,
      );
    }
    return answers;
  }

  /**
   * Turn one switch on or off.
   *
   * No audit row: `audit_events.subject_id` is a uuid, and this subject is a (event, channel) pair that has none.
   * The platform's other settings are not audited either, and inventing a uuid for a pair would put a row in the
   * trail that names a thing which does not exist. `updated_at` on the row is what says when it last moved.
   *
   * An unknown event or channel is refused rather than stored: a preference for a pair that does not exist is a
   * row nothing will ever read, and it would show up on the next read as a switch the screen cannot draw.
   */
  async set(input: { eventCode: string; channel: string; enabled: boolean; actorUserId?: string }) {
    const channel = input.channel as NotificationChannel;
    if (!NOTIFICATION_CHANNELS.includes(channel)) {
      throw new BadRequestException(`Unknown channel ${input.channel}`);
    }
    if (!notificationEvent(input.eventCode)) {
      throw new BadRequestException(`Unknown notification event ${input.eventCode}`);
    }
    const [existing] = await this.db
      .select()
      .from(schema.notificationPreferences)
      .where(
        and(
          eq(schema.notificationPreferences.eventCode, input.eventCode),
          eq(schema.notificationPreferences.channel, channel),
        ),
      );
    const before = existing?.enabled ?? notificationPreferenceDefaults().find((p) => p.eventCode === input.eventCode && p.channel === channel)!.enabled;
    if (before === input.enabled && existing) return { eventCode: input.eventCode, channel, enabled: input.enabled, isDefault: false };

    await this.db
      .insert(schema.notificationPreferences)
      .values({ eventCode: input.eventCode, channel, enabled: input.enabled })
      .onConflictDoUpdate({
        target: [schema.notificationPreferences.eventCode, schema.notificationPreferences.channel],
        set: { enabled: input.enabled, updatedAt: new Date() },
      });

    return { eventCode: input.eventCode, channel, enabled: input.enabled, isDefault: false };
  }

  /** The catalogue itself, so a screen lists the events that exist rather than the ones it remembers. */
  catalogue() {
    return {
      events: NOTIFICATION_EVENTS.map((event) => ({
        code: event.code,
        category: event.category,
        labelAr: event.labelAr,
        declaredOnly: event.declaredOnly === true,
      })),
      channels: [...NOTIFICATION_CHANNELS],
    };
  }

  /**
   * Which channels this deployment can actually deliver on.
   *
   * A switch can be on with nothing behind it, and that is invisible in the preferences themselves: a column with
   * no sender and a column whose every send failed both read as "no rows" to anyone looking at the record. So the
   * read says which channels are wired, and why a channel is not - a configuration fact, stated as one, rather
   * than a fake attempt written into the delivery table to make absence mean something.
   *
   * `journal` is always true: the row is the channel and it is written in the same transaction as the event.
   */
  channelsWired(input: { push: boolean; email: boolean }): { channel: NotificationChannel; wired: boolean; note: string | null }[] {
    return [
      { channel: 'journal', wired: true, note: null },
      {
        channel: 'push',
        wired: input.push,
        note: input.push ? null : 'مفيش مزوّد إشعارات مضبوط على السيرفر، فالتنبيهات مش بتوصل على الأجهزة.',
      },
      {
        channel: 'email',
        wired: input.email,
        note: input.email ? null : 'مفيش بريد مضبوط على السيرفر، فعمود البريد مش بيبعت أي رسالة مهما كان مفتوح.',
      },
    ];
  }
}
