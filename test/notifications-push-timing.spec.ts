import { describe, expect, it } from 'vitest';
import { NotificationsService, type NotificationRow } from '../src/modules/notifications/notifications.service.js';
import { PushService } from '../src/modules/push/push.service.js';
import { schema } from '../src/db/db.js';

/**
 * Push timing, which is not a detail.
 *
 * The invitation row is written inside the campaign-submit transaction, and the pool connection push
 * uses cannot see an uncommitted row. Firing the push there meant the delivery row's foreign key
 * pointed at a notification no other connection could see, so the write failed and the console feed
 * said "no attempt was made" about an attempt that had already reached FCM. It also meant a phone
 * could buzz about a campaign whose transaction then rolled back.
 */

const NOTIFICATION_ID = '11111111-1111-4111-8111-111111111111';

const row = (overrides: Partial<NotificationRow> = {}): NotificationRow =>
  ({
    userId: '22222222-2222-4222-8222-222222222222',
    category: 'invitations',
    title: 'دعوة للمشاركة في حملة {campaign}',
    body: 'دعتك {brand} للمشاركة في حملة {campaign}.',
    bodyParams: { brand: 'Glow Lab', campaign: 'حملة' },
    subjectType: 'invitation',
    subjectId: null,
    subjectNames: { campaign: 'حملة' },
    actionLabel: 'عرض الدعوة',
    actionKind: 'primary',
    actionTarget: '/invitations/x',
    icon: 'invitation',
    ...overrides,
  }) as NotificationRow;

/** An executor that only has to answer the one insert `write` makes. */
const executor = (written = [{ id: NOTIFICATION_ID }]) =>
  ({ insert: () => ({ values: () => ({ returning: async () => written }) }) }) as never;

const recorder = () => {
  const pushed: { notificationId: string; row: NotificationRow }[] = [];
  return { pushed, service: { dispatch: async (rows: typeof pushed) => void pushed.push(...rows) } as never };
};

describe('push goes out after the commit, not inside it', () => {
  it('writes the row without pushing, then pushes the committed id', async () => {
    const { pushed, service } = recorder();
    const svc = new NotificationsService(executor(), service);

    const staged = await svc.stage(executor(), [row()]);
    // The journal row exists and nothing has been sent: this is the window the transaction owns.
    expect(staged).toHaveLength(1);
    expect(staged[0].notificationId).toBe(NOTIFICATION_ID);
    expect(pushed).toHaveLength(0);

    await svc.push(staged);
    expect(pushed).toHaveLength(1);
    expect(pushed[0].notificationId).toBe(NOTIFICATION_ID);
  });

  it('emit does both, for the callers that are not inside a transaction', async () => {
    const { pushed, service } = recorder();
    const svc = new NotificationsService(executor(), service);

    await svc.emit(executor(), [row()]);
    expect(pushed).toHaveLength(1);
  });

  it('pushes nothing when the journal write failed, rather than a row with no notification', async () => {
    const { pushed, service } = recorder();
    const failing = { insert: () => ({ values: () => ({ returning: async () => { throw new Error('insert failed'); } }) }) } as never;
    const svc = new NotificationsService(failing, service);

    const staged = await svc.stage(failing, [row()]);
    expect(staged).toHaveLength(0);
    await svc.push(staged);
    expect(pushed).toHaveLength(0);
  });
});

describe('a delivery that cannot be recorded is still visible', () => {
  it('writes a failed row of its own when the linked insert is rejected', async () => {
    const attempts: unknown[][] = [];
    let call = 0;
    // The first insert is the real delivery row and is rejected, as the foreign key did in production.
    // The second is the fallback, which must land so the feed shows an attempt with its reason.
    const db = {
      insert: (table: unknown) => ({
        values: async (values: unknown) => {
          attempts.push([table, values]);
          call += 1;
          if (call === 1) throw new Error('insert or update on table "push_deliveries" violates foreign key constraint');
          return undefined;
        },
      }),
    } as never;
    const push = new PushService(db, { client: null, iosEnabled: false, web: null });

    await (push as unknown as { record: (input: Record<string, unknown>) => Promise<void> }).record({
      notificationId: NOTIFICATION_ID,
      userId: '22222222-2222-4222-8222-222222222222',
      deviceId: '33333333-3333-4333-8333-333333333333',
      platform: 'ANDROID',
      status: 'FAILED',
      errorCode: 'UNREGISTERED',
      errorMessage: 'NotRegistered',
    });

    expect(attempts).toHaveLength(2);
    const fallback = attempts[1][1] as Record<string, unknown>;
    expect(attempts[1][0]).toBe(schema.pushDeliveries);
    expect(fallback.notificationId).toBeNull();
    expect(fallback.errorCode).toBe('PUSH_RECORD_FAILED');
    expect(String(fallback.errorMessage)).toContain('foreign key');
    expect(fallback.status).toBe('FAILED');
  });
});
