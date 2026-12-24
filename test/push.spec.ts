import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync, verify } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { DevicesService } from '../src/modules/devices/devices.service.js';
import { NotificationsService, type NotificationRow } from '../src/modules/notifications/notifications.service.js';
import { FcmClient } from '../src/modules/push/fcm.js';
import { PushService } from '../src/modules/push/push.service.js';
import { createSeededTestApp, type TestCtx } from './helpers.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const ACCOUNT = { projectId: 'zmarketeer-push', clientEmail: 'push@zmarketeer-push.iam.gserviceaccount.com', privateKey: PRIVATE_KEY };

type Stub = { status?: number; body: unknown };
type Call = { url: string; init: any };

/** A fetch that answers in order and keeps every call, so the wire can be inspected rather than trusted. */
function stubFetch(responses: Stub[]) {
  const calls: Call[] = [];
  const queue = [...responses];
  const impl = async (url: any, init?: any) => {
    calls.push({ url: String(url), init });
    const next = queue.shift() ?? { status: 200, body: {} };
    const status = next.status ?? 200;
    const text = typeof next.body === 'string' ? next.body : JSON.stringify(next.body);
    return { ok: status >= 200 && status < 300, status, text: async () => text } as unknown as Response;
  };
  return { fetch: impl as unknown as typeof fetch, calls };
}

const tokenResponse = { status: 200, body: { access_token: 'ya29.fake-access-token', expires_in: 3600 } };
type SentMessage = { token: string; title: string; body: string; data: Record<string, string>; channelId?: string };
const message = { token: 'device-token-1', title: 'عرض سعر جديد', body: 'اقترحت سلمى سعراً جديداً.', data: { notificationId: 'n1' }, channelId: 'zmarketeer-default' };

describe('the FCM v1 transport', () => {
  it('signs the token exchange with the service account key and posts one v1 message', async () => {
    const stub = stubFetch([tokenResponse, { status: 200, body: { name: 'projects/zmarketeer-push/messages/42' } }]);
    const client = new FcmClient(ACCOUNT, stub.fetch, () => 1_700_000_000_000);

    const result = await client.send(message);
    expect(result).toEqual({ ok: true, messageId: 'projects/zmarketeer-push/messages/42' });

    // The exchange: a bearer grant whose assertion is an RS256 JWT this service account signed.
    const exchange = stub.calls[0];
    expect(exchange.url).toBe('https://oauth2.googleapis.com/token');
    const form = new URLSearchParams(exchange.init.body);
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const assertion = form.get('assertion')!;
    const [header, claims, signature] = assertion.split('.');
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toMatchObject({ alg: 'RS256', typ: 'JWT' });
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toMatchObject({
      iss: ACCOUNT.clientEmail,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
    });
    // Verified against the public half: the assertion is really signed by the configured key.
    expect(verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, 'base64url'))).toBe(true);

    // The send: project in the path, the access token in the header, the message in the v1 shape.
    const send = stub.calls[1];
    expect(send.url).toBe('https://fcm.googleapis.com/v1/projects/zmarketeer-push/messages:send');
    expect(send.init.headers.Authorization).toBe('Bearer ya29.fake-access-token');
    const body = JSON.parse(send.init.body);
    expect(body.message.token).toBe('device-token-1');
    expect(body.message.notification).toEqual({ title: message.title, body: message.body });
    expect(body.message.android.notification.channelId).toBe('zmarketeer-default');
    expect(body.message.apns.payload.aps.sound).toBe('default');
    expect(body.message.data).toEqual({ notificationId: 'n1' });
  });

  it('exchanges the assertion once and reuses the access token', async () => {
    const stub = stubFetch([tokenResponse, { status: 200, body: { name: 'a' } }, { status: 200, body: { name: 'b' } }]);
    const client = new FcmClient(ACCOUNT, stub.fetch, () => 1_700_000_000_000);
    await client.send(message);
    await client.send(message);
    expect(stub.calls.filter((c) => c.url.includes('oauth2'))).toHaveLength(1);
    expect(stub.calls.filter((c) => c.url.includes('messages:send'))).toHaveLength(2);
  });

  it('treats a token the provider no longer knows as dead, and a bad payload as ours', async () => {
    const unregistered = stubFetch([
      tokenResponse,
      { status: 404, body: { error: { status: 'NOT_FOUND', message: 'Requested entity was not found.', details: [{ errorCode: 'UNREGISTERED' }] } } },
    ]);
    const dead = await new FcmClient(ACCOUNT, unregistered.fetch).send(message);
    expect(dead).toMatchObject({ ok: false, code: 'UNREGISTERED', deadToken: true });

    const malformed = stubFetch([
      tokenResponse,
      { status: 400, body: { error: { status: 'INVALID_ARGUMENT', message: 'Invalid JSON payload received.' } } },
    ]);
    const ours = await new FcmClient(ACCOUNT, malformed.fetch).send(message);
    expect(ours).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT', deadToken: false });

    const outage = stubFetch([tokenResponse, { status: 503, body: { error: { status: 'UNAVAILABLE', message: 'Try again.' } } }]);
    const retry = await new FcmClient(ACCOUNT, outage.fetch).send(message);
    expect(retry).toMatchObject({ ok: false, code: 'UNAVAILABLE', deadToken: false });
  });
});

describe('delivering the journal to a phone', () => {
  let ctx: TestCtx;
  let devices: DevicesService;
  let influencerUserId: string;

  const row = (over: Partial<NotificationRow> = {}): NotificationRow => ({
    userId: influencerUserId,
    category: 'invitations',
    title: 'عرض سعر جديد بانتظار موافقتك',
    body: 'اقترحت {influencer} سعراً جديداً لحملة {campaign}.',
    bodyParams: { influencer: 'سلمى', campaign: 'شتاء نايل' },
    subjectType: 'invitation',
    subjectId: null,
    subjectNames: { campaign: 'شتاء نايل' },
    actorKind: 'brand',
    actorId: null,
    actorName: 'نايل كوفي',
    actorInitials: 'نك',
    status: 'amount',
    statusLabel: 'بانتظار الموافقة',
    actionLabel: 'مراجعة العرض',
    actionKind: 'primary',
    actionTarget: '/campaigns/1',
    icon: 'price',
    ...over,
  });

  const deliveries = () => ctx.db.select().from(schema.pushDeliveries).where(eq(schema.pushDeliveries.userId, influencerUserId));
  const tokenRow = async (token: string) =>
    (await ctx.db.select().from(schema.deviceTokens).where(eq(schema.deviceTokens.token, token)))[0];

  beforeAll(async () => {
    ({ ctx: ctx } = await createSeededTestApp());
    devices = ctx.app.get(DevicesService);
    const users = await ctx.db.select({ id: schema.users.id, email: schema.users.email }).from(schema.users);
    influencerUserId = users.find((u) => u.email === 'influencer1@example.com')!.id;
  }, 240000);

  afterAll(async () => {
    await ctx.close();
  });

  it('sends the row the journal just committed, with its placeholders filled in', async () => {
    await devices.register(influencerUserId, { token: 'android-token-a', platform: 'ANDROID', appVersion: '0.1.0' });
    const send = vi.fn(async (_m: SentMessage) => ({ ok: true as const, messageId: 'projects/zmarketeer-push/messages/7' }));
    const push = new PushService(ctx.db, { client: { send } as unknown as FcmClient, iosEnabled: false, web: null });
    const notifications = new NotificationsService(ctx.db, push);

    const before = (await deliveries()).length;
    await notifications.emit(ctx.db, [row()]);

    expect(send).toHaveBeenCalledTimes(1);
    const sent = send.mock.calls[0][0];
    // The lock screen reads a sentence, not a template: the placeholders are filled server-side.
    expect(sent.body).toBe('اقترحت سلمى سعراً جديداً لحملة شتاء نايل.');
    expect(sent.data.category).toBe('invitations');

    const written = await deliveries();
    expect(written.length).toBe(before + 1);
    const last = written[written.length - 1];
    expect(last.status).toBe('SENT');
    expect(last.providerMessageId).toBe('projects/zmarketeer-push/messages/7');
    expect(last.notificationId).not.toBeNull();
  });

  it('skips iOS while the project holds no APNs key, and records the reason instead of pretending', async () => {
    await devices.register(influencerUserId, { token: 'ios-token-a', platform: 'IOS' });
    const send = vi.fn(async (_m: SentMessage) => ({ ok: true as const, messageId: 'unused' }));
    const push = new PushService(ctx.db, { client: { send } as unknown as FcmClient, iosEnabled: false, web: null });
    // A fresh journal row: the one the previous test sent already carries a delivery row, and a decided
    // notification is never dispatched again.
    const fresh = await new NotificationsService(ctx.db).write(ctx.db, [row()]);

    await push.dispatch([{ notificationId: fresh[0].id, row: row() }]);

    const iosDelivery = (await deliveries()).filter((d) => d.platform === 'IOS');
    expect(iosDelivery.length).toBeGreaterThan(0);
    expect(iosDelivery[0].status).toBe('SKIPPED');
    expect(iosDelivery[0].errorCode).toBe('IOS_APNS_NOT_CONFIGURED');
    // Nothing was attempted against a token that cannot work yet.
    expect(send.mock.calls.every((c) => c[0].token !== 'ios-token-a')).toBe(true);
  });

  it('revokes a token the provider says is gone, and does not try it again', async () => {
    await devices.register(influencerUserId, { token: 'android-token-dead', platform: 'ANDROID' });
    const send = vi.fn(async (_m: SentMessage) => ({
      ok: false as const,
      status: 404,
      code: 'UNREGISTERED',
      message: 'Requested entity was not found.',
      deadToken: true,
    }));
    const push = new PushService(ctx.db, { client: { send } as unknown as FcmClient, iosEnabled: false, web: null });
    const notification = await new NotificationsService(ctx.db).write(ctx.db, [row()]);

    await push.dispatch([{ notificationId: notification[0].id, row: row() }]);
    const dead = await tokenRow('android-token-dead');
    expect(dead.revokedAt).not.toBeNull();

    const failed = (await deliveries()).filter((d) => d.deviceId === dead.id);
    expect(failed[0].status).toBe('FAILED');
    expect(failed[0].errorCode).toBe('UNREGISTERED');

    // A revoked token is not a recipient any more.
    send.mockClear();
    await push.dispatch([{ notificationId: notification[0].id, row: row() }]);
    expect(send.mock.calls.some((c) => c[0].token === 'android-token-dead')).toBe(false);
  });

  it('sends nothing at all when no service account is configured', async () => {
    const push = new PushService(ctx.db, { client: null, iosEnabled: false, web: null });
    expect(push.enabled).toBe(false);
    const before = (await deliveries()).length;
    await push.dispatch([{ notificationId: '00000000-0000-0000-0000-000000000000', row: row() }]);
    expect((await deliveries()).length).toBe(before);
    // And the journal still works: a deployment without push is not a broken journal.
    const page = await new NotificationsService(ctx.db).list(influencerUserId);
    expect(page.rows.length).toBeGreaterThan(0);
  });

  it('keeps the token for an unregisterable device when the provider itself is unreachable', async () => {
    await devices.register(influencerUserId, { token: 'android-token-flaky', platform: 'ANDROID' });
    const send = vi.fn(async (_m: SentMessage) => {
      throw new Error('connect ETIMEDOUT fcm.googleapis.com');
    });
    const push = new PushService(ctx.db, { client: { send } as unknown as FcmClient, iosEnabled: false, web: null });
    const notification = await new NotificationsService(ctx.db).write(ctx.db, [row()]);

    await push.dispatch([{ notificationId: notification[0].id, row: row() }]);

    const flaky = await tokenRow('android-token-flaky');
    expect(flaky.revokedAt).toBeNull();
    const attempt = (await deliveries()).filter((d) => d.deviceId === flaky.id);
    expect(attempt[0]).toMatchObject({ status: 'FAILED', errorCode: 'TRANSPORT' });
  });
});
