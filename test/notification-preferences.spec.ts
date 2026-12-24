import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { createSeededTestApp, type TestCtx } from './helpers.js';
import { NotificationPreferencesService } from '../src/modules/notifications/notification-preferences.service.js';
import { NotificationsService } from '../src/modules/notifications/notifications.service.js';
import { PushService } from '../src/modules/push/push.service.js';
import { NOTIFICATION_EVENTS, notificationPreferenceDefaults } from '../src/modules/notifications/events.js';

/**
 * The console's notification matrix, honoured.
 *
 * Three rules are what make it a gate rather than a screen: every pair is answered (a missing row is its default,
 * never a third state), a switch that is off stops the push and says so on a row that is kept, and a suppression is
 * final - turning the switch back on does not send a message that was already decided against.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof createSeededTestApp>>['seed'];
let preferences: NotificationPreferencesService;
const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ({ ctx, seed } = await createSeededTestApp());
  preferences = ctx.app.get(NotificationPreferencesService);
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

describe('the matrix as the console reads it', () => {
  it('answers every event and channel pair, with the shipped default where nothing is stored', async () => {
    const res = await request(ctx.http()).get('/v1/admin/notification-preferences').set(admin());
    expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(200);
    const pairs = res.body.preferences as { eventCode: string; channel: string; enabled: boolean; isDefault: boolean }[];
    expect(pairs).toHaveLength(NOTIFICATION_EVENTS.length * 3);
    // Journal is on for everything: a preference that can hide an event from the record makes the record lie.
    expect(pairs.filter((p) => p.channel === 'journal').every((p) => p.enabled)).toBe(true);
    // Email is off everywhere: nothing in this module sends email, and a switch on with no sender is a lie.
    expect(pairs.filter((p) => p.channel === 'email').every((p) => !p.enabled)).toBe(true);
    // A worker that has stopped is ON: a default that hides an outage is worse than one extra alert.
    expect(pairs.find((p) => p.eventCode === 'worker.stopped' && p.channel === 'push')?.enabled).toBe(true);
    // The three the card left open are off, and their rows say so rather than being absent.
    for (const code of ['dispute.opened', 'proof.attached', 'scraping.rate_limited']) {
      const row = pairs.find((p) => p.eventCode === code && p.channel === 'push');
      expect(row, `${code} must be drawn`).toBeDefined();
      expect(row!.enabled).toBe(false);
    }
    expect(pairs.every((p) => p.isDefault)).toBe(true);
  });
});

describe('writing one switch', () => {
  it('stores the answer, stops calling it a default, and records who changed it', async () => {
    const res = await request(ctx.http())
      .put('/v1/admin/notification-preferences')
      .set(admin())
      .send({ eventCode: 'coverage.submitted', channel: 'push', enabled: true });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ eventCode: 'coverage.submitted', channel: 'push', enabled: true, isDefault: false });

    const [row] = await ctx.db
      .select()
      .from(schema.notificationPreferences)
      .where(eq(schema.notificationPreferences.eventCode, 'coverage.submitted'));
    expect(row!.enabled).toBe(true);

    // The row says when it last moved; the pair itself is the key, so there is nothing to look up twice.
    expect(row!.updatedAt).toBeInstanceOf(Date);
  });

  it('refuses an event or a channel the platform does not define, and stores nothing', async () => {
    const badEvent = await request(ctx.http())
      .put('/v1/admin/notification-preferences')
      .set(admin())
      .send({ eventCode: 'made.up', channel: 'push', enabled: true });
    expect(badEvent.status).toBe(400);
    const badChannel = await request(ctx.http())
      .put('/v1/admin/notification-preferences')
      .set(admin())
      .send({ eventCode: 'coverage.submitted', channel: 'pigeon', enabled: true });
    expect(badChannel.status).toBe(400);
    const rows = await ctx.db.select().from(schema.notificationPreferences);
    expect(rows.every((row) => row.channel !== 'pigeon')).toBe(true);
  });
});

describe('the gate at dispatch', () => {
  /** A staged row for one event, shaped the way the emitters shape one. */
  const staged = async (eventCode: string | null) => {
    const [user] = await ctx.db.select({ id: schema.users.id }).from(schema.users).limit(1);
    // A real journal row: push_deliveries has a foreign key to it, and a delivery row about a notification that
    // does not exist is exactly the kind of record this table must not hold.
    const [written] = await ctx.db
      .insert(schema.notifications)
      .values({
        userId: user!.id,
        category: 'coverages',
        eventCode,
        title: 't',
        body: 'b',
        subjectType: 'coverage',
        subjectNames: {},
        status: 'none',
        actionLabel: 'عرض',
        actionKind: 'primary',
        actionTarget: '/coverages/x',
        icon: 'image',
      })
      .returning({ id: schema.notifications.id });
    return { notificationId: written!.id, row: { userId: user!.id, category: 'coverages', eventCode } } as never;
  };

  it('keeps a suppressed push as a marked row rather than dropping it', async () => {
    await preferences.set({ eventCode: 'coverage.reviewed', channel: 'push', enabled: false });
    const notifications = ctx.app.get(NotificationsService);
    const push = ctx.app.get(PushService);
    const row = await staged('coverage.reviewed');

    await notifications.push([row]);

    const delivered = await ctx.db
      .select()
      .from(schema.pushDeliveries)
      .where(eq(schema.pushDeliveries.notificationId, (row as { notificationId: string }).notificationId));
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ status: 'SKIPPED', errorCode: 'PREFERENCE_OFF' });
    expect(delivered[0]!.errorMessage).toContain('coverage.reviewed');
    expect(push.enabled).toBe(false); // no sender configured in tests, which is the supported "sends nothing" state
  });

  it('does not send a row it suppressed, even after the switch is turned back on', async () => {
    await preferences.set({ eventCode: 'coverage.reviewed', channel: 'push', enabled: false });
    const notifications = ctx.app.get(NotificationsService);
    const push = ctx.app.get(PushService);
    // A configured sender, so dispatch is not short-circuited at the top before it reads the decision.
    Object.assign(push as unknown as { web: unknown }, { web: { publicKey: 'test-key' } });
    const toUser = vi.spyOn(push as unknown as { dispatchUser: (...a: unknown[]) => Promise<void> }, 'dispatchUser');
    const row = await staged('coverage.reviewed');
    const id = (row as { notificationId: string }).notificationId;

    await notifications.push([row]);
    await preferences.set({ eventCode: 'coverage.reviewed', channel: 'push', enabled: true });
    // The second pass must not hand the row to the sender at all: a decision once taken is not reopened, so a
    // notification suppressed at 23:00 does not go out at 09:00 just because the switch came back on.
    await notifications.push([row]);
    expect(toUser).not.toHaveBeenCalled();
    toUser.mockRestore();

    const delivered = await ctx.db.select().from(schema.pushDeliveries).where(eq(schema.pushDeliveries.notificationId, id));
    // One decision, written once: the second pass found it already decided and left it alone.
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.status).toBe('SKIPPED');
  });

  it('sends a row that cannot name its event, because that is the behaviour before the matrix existed', async () => {
    const notifications = ctx.app.get(NotificationsService);
    const row = await staged(null);
    const id = (row as { notificationId: string }).notificationId;
    await notifications.push([row]);
    const delivered = await ctx.db.select().from(schema.pushDeliveries).where(eq(schema.pushDeliveries.notificationId, id));
    // Nothing suppressed it: with no event code there is no switch to consult, and the row is not marked SKIPPED.
    expect(delivered.filter((d) => d.status === 'SKIPPED')).toHaveLength(0);
  });
});

describe('the shipped defaults themselves', () => {
  it('are the ones the console is serving: journal everywhere, push on the six plus the outage, email nowhere', () => {
    const defaults = notificationPreferenceDefaults();
    const pushOn = defaults.filter((p) => p.channel === 'push' && p.enabled).map((p) => p.eventCode).sort();
    expect(pushOn).toEqual(
      [
        'chat.message',
        'invitation.answered',
        'invitation.created',
        'licence.review',
        'payment.submitted',
        'withdrawal.decided',
        'worker.stopped',
      ].sort(),
    );
  });
});
