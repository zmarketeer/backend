import { eq } from 'drizzle-orm';
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { NotificationsService, type NotificationRow } from '../src/modules/notifications/notifications.service.js';
import { NotificationPreferencesService } from '../src/modules/notifications/notification-preferences.service.js';
import type { MailService, MailMessage } from '../src/mail/mail.service.js';

/**
 * The email column of the notification matrix.
 *
 * The matrix has three channels and two of them were real: the journal writes a row, push writes a delivery row per
 * device. Email was a switch with no sender behind it, which is a promise the platform does not keep - and the
 * console drew the column. This proves the third channel: it is gated by the same stored preference as push, it
 * reads the address at dispatch, and every attempt is recorded, including the ones that never left.
 */
let ctx: TestCtx;
let preferences: NotificationPreferencesService;
/** A real person to notify: the row is written for them and the address is read from their account. */
let person: { id: string; email: string };

beforeAll(async () => {
  ctx = await createTestApp();
  await seededContext(ctx, 2);
  preferences = new NotificationPreferencesService(ctx.db as any);
  const [found] = await ctx.db.select({ id: schema.users.id, email: schema.users.email }).from(schema.users).limit(1);
  person = found!;
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

/** A mail service that records what it was asked to send and answers whatever the test says. */
function fakeMail(answer = true) {
  const sent: MailMessage[] = [];
  const service = {
    send: async (message: MailMessage) => {
      sent.push(message);
      return answer;
    },
  } as unknown as MailService;
  return { service, sent };
}

const row = (over: Partial<NotificationRow> = {}): NotificationRow => ({
  userId: person.id,
  category: 'payments',
  title: 'إيصال تحويل جديد',
  body: 'رفع البراند إيصال تحويل للمراجعة.',
  bodyParams: {},
  subjectType: 'payment',
  eventCode: 'payment.submitted',
  // The columns an emitter always fills and the table has no default for. A fixture that left them out would be a
  // row the platform cannot write rather than a row it chose not to send.
  icon: 'wallet',
  status: 'requires_action',
  actionLabel: 'مراجعة الدفعة',
  actionKind: 'primary',
  actionTarget: '/payments',
  ...over,
});

/** One staged row, written for real, so the delivery record has a notification to point at. */
async function staged(service: NotificationsService, over: Partial<NotificationRow> = {}) {
  const written = await service.stage(ctx.db as any, [row(over)]);
  expect(written).toHaveLength(1);
  return written;
}

describe('the email channel', () => {
  it('sends nothing and records why when the switch is off', async () => {
    const { service: mail, sent } = fakeMail();
    const notifications = new NotificationsService(ctx.db as any, undefined, preferences, undefined, mail);
    const batch = await staged(notifications);
    await notifications.email(batch);
    expect(sent).toHaveLength(0);
    const [record] = await ctx.db
      .select()
      .from(schema.notificationEmails)
      .where(eq(schema.notificationEmails.notificationId, batch[0]!.notificationId))
      .limit(1);
    expect(record?.status).toBe('SKIPPED');
    expect(record?.errorCode).toBe('PREFERENCE_OFF');
  });

  it('sends one email to the person’s own address when the switch is on, and records it as sent', async () => {
    await preferences.set({ eventCode: 'payment.submitted', channel: 'email', enabled: true });
    const { service: mail, sent } = fakeMail(true);
    const notifications = new NotificationsService(ctx.db as any, undefined, preferences, undefined, mail);
    const batch = await staged(notifications);
    await notifications.email(batch);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe(person.email);
    expect(sent[0]!.subject).toBe('إيصال تحويل جديد');
    const [record] = await ctx.db
      .select()
      .from(schema.notificationEmails)
      .where(eq(schema.notificationEmails.notificationId, batch[0]!.notificationId))
      .limit(1);
    expect(record?.status).toBe('SENT');
    expect(record?.toAddress).toBe(sent[0]!.to);
  });

  it('records a refusal as failed and does not throw, so the event that caused it still stands', async () => {
    const { service: mail } = fakeMail(false);
    const notifications = new NotificationsService(ctx.db as any, undefined, preferences, undefined, mail);
    const batch = await staged(notifications);
    await expect(notifications.email(batch)).resolves.toBeUndefined();
    const [record] = await ctx.db
      .select()
      .from(schema.notificationEmails)
      .where(eq(schema.notificationEmails.notificationId, batch[0]!.notificationId))
      .limit(1);
    expect(record?.status).toBe('FAILED');
    expect(record?.errorCode).toBe('RELAY_REFUSED');
  });

  it('does nothing at all when the deployment has no mail relay', async () => {
    const notifications = new NotificationsService(ctx.db as any, undefined, preferences);
    const batch = await staged(notifications);
    await expect(notifications.email(batch)).resolves.toBeUndefined();
    const records = await ctx.db
      .select()
      .from(schema.notificationEmails)
      .where(eq(schema.notificationEmails.notificationId, batch[0]!.notificationId));
    // No relay means no channel: a row claiming an attempt would say the platform tried to send something it has
    // no way to send.
    expect(records).toHaveLength(0);
  });

  it('says which channels are wired, so an empty email record is not read as a working channel', async () => {
    // The distinction the whole service keeps: absence of rows is not evidence of success. A channel with no relay
    // must say so where a person looks, without a fake attempt written into the delivery table.
    const wired = preferences.channelsWired({ push: false, email: false });
    expect(wired).toEqual([
      { channel: 'journal', wired: true, note: null },
      { channel: 'push', wired: false, note: expect.stringContaining('إشعارات') },
      { channel: 'email', wired: false, note: expect.stringContaining('بريد') },
    ]);
    expect(preferences.channelsWired({ push: true, email: true }).every((entry) => entry.wired && entry.note === null)).toBe(true);
  });

  it('honours the switch through the whole path, not only the leg called by name', async () => {
    const { service: mail, sent } = fakeMail(true);
    const notifications = new NotificationsService(ctx.db as any, undefined, preferences, undefined, mail);
    await notifications.emit(ctx.db as any, [row({ title: 'عبر المسار الكامل' })]);
    expect(sent.map((message) => message.subject)).toContain('عبر المسار الكامل');
  });
});
