import { Inject, Injectable } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { DB, schema, type Db } from '../../db/db.js';

/**
 * What the app sends up when it has a token. The platform is the app's own platform, not a guess
 * from the token's shape: an APNs token and an FCM token are both opaque strings, and only the app
 * knows which it holds. `appVersion` is optional because an old build has nothing to report.
 */
export const registerDeviceSchema = z.object({
  token: z.string().trim().min(10).max(4096),
  platform: z.enum(['IOS', 'ANDROID']),
  appVersion: z.string().trim().max(40).optional(),
});
export type RegisterDeviceInput = z.infer<typeof registerDeviceSchema>;

export const unregisterDeviceSchema = z.object({ token: z.string().trim().min(10).max(4096) });

/**
 * What a browser sends up instead of a token: the endpoint its push service gave it, and the two
 * keys our server encrypts to. The endpoint is the row's identity here exactly as a device token is
 * for a phone, so a second visit updates the same row rather than adding one.
 */
export const registerWebDeviceSchema = z.object({
  endpoint: z.string().trim().url().max(4096),
  keys: z.object({
    p256dh: z.string().trim().min(16).max(255),
    auth: z.string().trim().min(8).max(255),
  }),
  appVersion: z.string().trim().max(40).optional(),
});
export type RegisterWebDeviceInput = z.infer<typeof registerWebDeviceSchema>;

@Injectable()
export class DevicesService {
  constructor(@Inject(DB) private readonly db: Db) {}

  /**
   * Register this install for the caller, or move it to them if it was somebody else's.
   *
   * The token is the row's identity, not the user. A handset is not owned by an account: when a
   * second person signs in on the same phone, the row follows them, so a notification about the
   * first account can never appear on the second person's lock screen. Signing out and back in is
   * therefore one row that is revoked and un-revoked, not a growing pile.
   */
  async register(userId: string, input: RegisterDeviceInput) {
    const now = new Date();
    const [row] = await this.db
      .insert(schema.deviceTokens)
      .values({
        userId,
        platform: input.platform,
        token: input.token,
        appVersion: input.appVersion ?? null,
        lastSeenAt: now,
      })
      .onConflictDoUpdate({
        target: schema.deviceTokens.token,
        set: {
          userId,
          platform: input.platform,
          appVersion: input.appVersion ?? null,
          lastSeenAt: now,
          updatedAt: now,
          revokedAt: null,
        },
      })
      .returning({
        id: schema.deviceTokens.id,
        platform: schema.deviceTokens.platform,
        registeredAt: schema.deviceTokens.createdAt,
        lastSeenAt: schema.deviceTokens.lastSeenAt,
      });
    return row;
  }

  /**
   * Register this browser's subscription for the caller.
   *
   * Same rule as a phone: the endpoint is the row, and whoever is signed in owns it. A browser that
   * changes hands (two people on one laptop) moves the row, so a notification about the first
   * account can never ring on the second person's screen. Re-registering refreshes the keys, which is
   * what a browser does when it rotates them.
   */
  async registerWeb(userId: string, input: RegisterWebDeviceInput) {
    const now = new Date();
    const [row] = await this.db
      .insert(schema.deviceTokens)
      .values({
        userId,
        platform: 'WEB',
        token: input.endpoint,
        p256dh: input.keys.p256dh,
        auth: input.keys.auth,
        appVersion: input.appVersion ?? null,
        lastSeenAt: now,
      })
      .onConflictDoUpdate({
        target: schema.deviceTokens.token,
        set: {
          userId,
          platform: 'WEB',
          p256dh: input.keys.p256dh,
          auth: input.keys.auth,
          appVersion: input.appVersion ?? null,
          lastSeenAt: now,
          updatedAt: now,
          revokedAt: null,
        },
      })
      .returning({
        id: schema.deviceTokens.id,
        platform: schema.deviceTokens.platform,
        registeredAt: schema.deviceTokens.createdAt,
        lastSeenAt: schema.deviceTokens.lastSeenAt,
      });
    return row;
  }

  /**
   * Revoke one token, for its owner only. A token that has already moved to somebody else is not
   * theirs to revoke: the row belongs to the account that is signed in on the device now.
   */
  async unregister(userId: string, token: string) {
    const now = new Date();
    const revoked = await this.db
      .update(schema.deviceTokens)
      .set({ revokedAt: now, updatedAt: now })
      .where(
        and(
          eq(schema.deviceTokens.token, token),
          eq(schema.deviceTokens.userId, userId),
          isNull(schema.deviceTokens.revokedAt),
        ),
      )
      .returning({ id: schema.deviceTokens.id });
    return { revoked: revoked.length > 0 };
  }
}
