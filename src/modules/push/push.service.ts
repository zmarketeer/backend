import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import { loadConfig, type AppConfig } from '../../config.js';
import { DB, schema, type Db } from '../../db/db.js';
import type { NotificationRow } from '../notifications/notifications.service.js';
import { FcmClient, type ServiceAccount } from './fcm.js';

/** The channel the app creates on Android. FCM files a notification under Miscellaneous without it. */
export const ANDROID_CHANNEL_ID = 'zmarketeer-default';

export type PushOptions = { client: FcmClient | null; iosEnabled: boolean };

/**
 * The service account, from whichever shape the deployment supplies it in: the whole JSON file's
 * contents, or the three values a secret form can collect one at a time. A PEM pasted into an
 * environment variable keeps its newlines escaped, so both spellings of a newline are accepted.
 */
export function serviceAccountFrom(cfg: AppConfig): ServiceAccount | null {
  const whole = cfg.PUSH_FCM_SERVICE_ACCOUNT_JSON.trim();
  if (whole) {
    try {
      const parsed = JSON.parse(whole) as { project_id?: string; client_email?: string; private_key?: string };
      if (parsed.project_id && parsed.client_email && parsed.private_key) {
        return {
          projectId: parsed.project_id,
          clientEmail: parsed.client_email,
          privateKey: parsed.private_key.replace(/\\n/g, '\n'),
        };
      }
      new Logger('push').error(
        'PUSH_FCM_SERVICE_ACCOUNT_JSON is set but is not a service account: project_id, client_email and private_key are all required',
      );
    } catch (err) {
      new Logger('push').error(`PUSH_FCM_SERVICE_ACCOUNT_JSON is not JSON: ${(err as Error).message}`);
    }
  }
  const { PUSH_FCM_PROJECT_ID: projectId, PUSH_FCM_CLIENT_EMAIL: clientEmail, PUSH_FCM_PRIVATE_KEY: privateKey } = cfg;
  if (!projectId || !clientEmail || !privateKey) return null;
  return { projectId, clientEmail, privateKey: privateKey.replace(/\\n/g, '\n') };
}

export function optionsFromConfig(cfg: AppConfig): PushOptions {
  const account = serviceAccountFrom(cfg);
  if (!account) {
    // Once, at boot, and not per send: a deployment without credentials is a known state, and the
    // journal keeps working without it.
    new Logger('push').warn('push disabled: no FCM service account in configuration (PUSH_FCM_* are unset)');
    return { client: null, iosEnabled: false };
  }
  return { client: new FcmClient(account), iosEnabled: cfg.PUSH_IOS_ENABLED };
}

/** One journal row that was just written, with the id the insert gave it. */
export type PushedRow = { notificationId: string; row: NotificationRow };

/** `{brand}` and its siblings are placeholders the surface fills; a push has to fill them too. */
export function interpolate(text: string, params: Record<string, string | number>): string {
  return text.replace(/\{(\w+)\}/g, (whole, key: string) => (key in params ? String(params[key]) : whole));
}

@Injectable()
export class PushService {
  private readonly client: FcmClient | null;
  private readonly iosEnabled: boolean;
  private readonly logger = new Logger('push');

  constructor(
    @Inject(DB) private readonly db: Db,
    @Optional() options?: PushOptions,
  ) {
    const resolved = options ?? optionsFromConfig(loadConfig());
    this.client = resolved.client;
    this.iosEnabled = resolved.iosEnabled;
  }

  /** False when no service account is configured, which is a supported state: nothing is sent. */
  get enabled() {
    return this.client !== null;
  }

  /**
   * Deliver the rows a caller just committed to every live device their recipient has. Never throws:
   * the notification is already written, and a push that failed must not turn a completed action
   * into an error. Every attempt lands in push_deliveries, accepted, failed or skipped.
   */
  async dispatch(rows: PushedRow[]): Promise<void> {
    if (!this.client || rows.length === 0) return;
    const byUser = new Map<string, PushedRow[]>();
    for (const row of rows) {
      const list = byUser.get(row.row.userId) ?? [];
      list.push(row);
      byUser.set(row.row.userId, list);
    }
    for (const [userId, userRows] of byUser) {
      try {
        await this.dispatchUser(userId, userRows);
      } catch (err) {
        this.logger.error(`PUSH_DISPATCH_FAILED user=${userId} :: ${(err as Error).message}`);
      }
    }
  }

  private async dispatchUser(userId: string, rows: PushedRow[]) {
    const devices = await this.db
      .select()
      .from(schema.deviceTokens)
      .where(and(eq(schema.deviceTokens.userId, userId), isNull(schema.deviceTokens.revokedAt)));
    if (devices.length === 0) {
      // The quietest failure of all: a notification with nowhere to go. It is logged because the
      // journal row still appears in the app, so "she never got the push" would otherwise look
      // identical to "the sender never ran".
      this.logger.log(`PUSH_NO_DEVICE user=${userId} rows=${rows.length}`);
      return;
    }
    for (const row of rows) {
      for (const device of devices) {
        await this.deliver(userId, row, device);
      }
    }
  }

  private async deliver(userId: string, { notificationId, row }: PushedRow, device: typeof schema.deviceTokens.$inferSelect) {
    // iOS rides FCM too, but FCM only reaches APNs once the project holds an APNs auth key. Until
    // then a send is refused rather than attempted, and the reason is on the row instead of in
    // somebody's memory.
    if (device.platform === 'IOS' && !this.iosEnabled) {
      await this.record({
        notificationId,
        userId,
        deviceId: device.id,
        platform: device.platform,
        status: 'SKIPPED',
        errorCode: 'IOS_APNS_NOT_CONFIGURED',
        errorMessage: 'iOS delivery is off until the Firebase project holds an APNs auth key',
      });
      return;
    }

    let result: Awaited<ReturnType<FcmClient['send']>>;
    try {
      result = await this.client!.send({
        token: device.token,
        title: interpolate(row.title, row.bodyParams ?? {}),
        body: interpolate(row.body, row.bodyParams ?? {}),
        data: {
          notificationId,
          category: row.category,
          subjectType: row.subjectType,
          subjectId: row.subjectId ?? '',
          target: row.actionTarget,
        },
        channelId: ANDROID_CHANNEL_ID,
      });
    } catch (err) {
      // A refused exchange or an unreachable provider: the token is fine, so it stays registered.
      await this.record({
        notificationId,
        userId,
        deviceId: device.id,
        platform: device.platform,
        status: 'FAILED',
        errorCode: 'TRANSPORT',
        errorMessage: (err as Error).message.slice(0, 300),
      });
      return;
    }

    if (result.ok) {
      await this.record({
        notificationId,
        userId,
        deviceId: device.id,
        platform: device.platform,
        status: 'SENT',
        providerMessageId: result.messageId || null,
      });
      return;
    }

    await this.record({
      notificationId,
      userId,
      deviceId: device.id,
      platform: device.platform,
      status: 'FAILED',
      errorCode: result.code,
      errorMessage: result.message.slice(0, 300),
    });
    if (result.deadToken) {
      // Not deleted: a token that stopped working is a fact, and a row that says when and why beats
      // a row that vanished.
      await this.db
        .update(schema.deviceTokens)
        .set({ revokedAt: new Date(), updatedAt: new Date() })
        .where(eq(schema.deviceTokens.id, device.id));
    }
  }

  private async record(input: {
    notificationId: string;
    userId: string;
    deviceId: string;
    platform: 'IOS' | 'ANDROID';
    status: 'SENT' | 'FAILED' | 'SKIPPED';
    providerMessageId?: string | null;
    errorCode?: string;
    errorMessage?: string;
  }) {
    // One line per attempt, with the provider's own name for the message: the row in the database
    // is the record, but nothing outside the database can read it, and a deployment that cannot be
    // observed from the outside is a deployment nobody can prove.
    this.logger.log(
      `PUSH_${input.status} notification=${input.notificationId} device=${input.deviceId} platform=${input.platform}` +
        (input.providerMessageId ? ` provider=${input.providerMessageId}` : '') +
        (input.errorCode ? ` code=${input.errorCode}` : ''),
    );
    try {
      await this.db.insert(schema.pushDeliveries).values({
        notificationId: input.notificationId,
        userId: input.userId,
        deviceId: input.deviceId,
        platform: input.platform,
        status: input.status,
        providerMessageId: input.providerMessageId ?? null,
        errorCode: input.errorCode ?? null,
        errorMessage: input.errorMessage ?? null,
      });
    } catch (err) {
      // The delivery record is evidence, not the delivery itself: losing it must not lose the push.
      // But a row that vanishes is the console telling an operator nothing was attempted, which is a
      // different fact from "we could not write the record". So the failure is recorded as a row of
      // its own, without the notification link that just failed, and the feed shows the attempt and
      // its reason instead of an empty page.
      this.logger.error(`PUSH_DELIVERY_WRITE_FAILED device=${input.deviceId} :: ${(err as Error).message}`);
      try {
        await this.db.insert(schema.pushDeliveries).values({
          notificationId: null,
          userId: input.userId,
          deviceId: input.deviceId,
          platform: input.platform,
          status: 'FAILED',
          providerMessageId: input.providerMessageId ?? null,
          errorCode: 'PUSH_RECORD_FAILED',
          errorMessage: `The attempt could not be recorded against its notification: ${(err as Error).message}`.slice(0, 500),
        });
      } catch (again) {
        // Both writes failed: the log line above is all that is left, and it is better than silence.
        this.logger.error(`PUSH_DELIVERY_WRITE_FAILED_TWICE device=${input.deviceId} :: ${(again as Error).message}`);
      }
    }
  }
}
