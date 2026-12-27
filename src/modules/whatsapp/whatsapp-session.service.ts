import { Inject, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { openWith, sealWith } from '../../common/crypto.js';
import { decodeAuthValue, encodeAuthValue } from './whatsapp-auth-codec.js';
import { loadConfig } from '../../config.js';
import { DB, schema, type Db } from '../../db/db.js';
import { serviceName, writeLine } from '../../common/json-logger.js';

/**
 * The state a console may show, and the rule that decides it.
 *
 * Derived, never stored. A stored state is a second opinion about the same fact, and the one that goes
 * stale is always the stored one: a row that says LINKED because it was written when the socket was up
 * is a screen telling a person their number is connected while nothing is listening. So the state is a
 * function of the row and the clock, and the clock is what the heartbeat measures.
 */
export type WhatsAppState = 'NOT_LINKED' | 'WAITING_FOR_SCAN' | 'LINKED' | 'DISCONNECTED';

export type WhatsAppSessionView = {
  state: WhatsAppState;
  /** The code to draw, and when the one being drawn stops being valid. WAITING_FOR_SCAN only. */
  qr: { imageDataUrl: string; expiresAt: Date } | null;
  /** Who is linked, and since when. LINKED only. */
  linked: { phoneNumber: string; linkedAt: Date } | null;
  /**
   * A pairing request the worker has not answered yet, and when it was made.
   *
   * Null means there is no outstanding request. A time with no code beside it is the state that tells an
   * operator the request landed and the socket is not picking it up - which is a different screen from
   * "nothing was asked", and the difference is the whole reason this is on the body.
   */
  pairRequestedAt: Date | null;
  /** An unlink request the worker has not answered yet, and when it was made. Null when there is none. */
  unlinkRequestedAt: Date | null;
  updatedAt: Date;
};

/**
 * How old a heartbeat may be before the link is read as gone.
 *
 * A minute, and deliberately longer than the interval the socket writes at: a beat every fifteen
 * seconds means four missed beats before the console says disconnected, which is a pause rather than a
 * lie in the other direction. A deploy is expected to show exactly this gap for a few seconds.
 */
export const WHATSAPP_HEARTBEAT_STALE_MS = 60_000;

type Row = typeof schema.whatsappSession.$inferSelect;

@Injectable()
export class WhatsAppSessionService {
  private readonly sealKey: string;

  constructor(@Inject(DB) private readonly db: Db) {
    // Its own secret, not JWT_SECRET: see the comment in config.ts. Rotating this one on purpose does
    // invalidate the stored link, and the console reports it as needing a new pairing rather than as
    // connected, which is the honest outcome of losing the key.
    this.sealKey = `whatsapp-credentials:${loadConfig().WHATSAPP_CREDENTIAL_KEY}`;
  }

  /**
   * What the row means right now.
   *
   * Order matters, and it is the order of the facts: no credentials is not linked whatever else the row
   * carries; a pairing in flight is waiting for a scan while its code is valid; credentials with a live
   * heartbeat are linked; credentials without one are disconnected.
   */
  view(row: Row | undefined, now = new Date()): WhatsAppSessionView {
    const updatedAt = row?.updatedAt ?? now;
    if (!row || (!row.credsSealed && !row.qrSealed)) {
      return {
        state: 'NOT_LINKED',
        qr: null,
        linked: null,
        pairRequestedAt: row?.pairRequestedAt ?? null,
        unlinkRequestedAt: row?.unlinkRequestedAt ?? null,
        updatedAt,
      };
    }
    const qrValid = row.qrSealed && row.qrExpiresAt && row.qrExpiresAt.getTime() > now.getTime();
    if (!row.credsSealed && qrValid) {
      const imageDataUrl = openWith(this.sealKey, row.qrSealed as string);
      // A code that cannot be opened is a code that cannot be drawn: saying waiting-for-scan with
      // nothing to scan would leave the console polling a panel that never fills.
      if (imageDataUrl) {
        return {
          state: 'WAITING_FOR_SCAN',
          qr: { imageDataUrl, expiresAt: row.qrExpiresAt as Date },
          linked: null,
          pairRequestedAt: row.pairRequestedAt ?? null,
          unlinkRequestedAt: row.unlinkRequestedAt ?? null,
          updatedAt,
        };
      }
    }
    if (row.credsSealed) {
      const alive = row.heartbeatAt && now.getTime() - row.heartbeatAt.getTime() < WHATSAPP_HEARTBEAT_STALE_MS;
      if (alive && row.phoneNumber && row.linkedAt) {
        return {
          state: 'LINKED',
          qr: null,
          linked: { phoneNumber: row.phoneNumber, linkedAt: row.linkedAt },
          pairRequestedAt: row.pairRequestedAt ?? null,
          unlinkRequestedAt: row.unlinkRequestedAt ?? null,
          updatedAt,
        };
      }
      // Credentials exist but nothing is holding the socket up: the number is still ours to reconnect,
      // and the console must not claim it is connected in the meantime.
      return {
        state: 'DISCONNECTED',
        qr: null,
        linked: null,
        pairRequestedAt: row.pairRequestedAt ?? null,
        unlinkRequestedAt: row.unlinkRequestedAt ?? null,
        updatedAt,
      };
    }
    return {
      state: 'NOT_LINKED',
      qr: null,
      linked: null,
      pairRequestedAt: row.pairRequestedAt ?? null,
      unlinkRequestedAt: row.unlinkRequestedAt ?? null,
      updatedAt,
    };
  }

  /**
   * What the socket needs to resume: the credentials and the signal keys, opened.
   *
   * Returned as plain objects because Baileys mutates them in place, and because a caller that has to
   * unseal them itself would be a second place that knows the key.
   */
  async readAuth(): Promise<{ creds: unknown | null; keys: Record<string, Record<string, unknown>> }> {
    const row = await this.row();
    // Through the codec, never a bare parse: the library's keys are binary, and a plain parse hands the
    // socket its own credentials with every Buffer flattened into an object it rejects.
    const creds = row?.credsSealed ? decodeAuthValue(openWith(this.sealKey, row.credsSealed) ?? 'null') : null;
    const keys = row?.keysSealed ? decodeAuthValue<Record<string, Record<string, unknown>>>(openWith(this.sealKey, row.keysSealed) ?? '{}') : {};
    return { creds, keys };
  }

  /** The credentials, rewritten whenever the library changes them. */
  async writeCreds(creds: unknown, now = new Date()) {
    const row = await this.row();
    const values = { credsSealed: sealWith(this.sealKey, encodeAuthValue(creds)), updatedAt: now };
    if (row) await this.db.update(schema.whatsappSession).set(values).where(eq(schema.whatsappSession.id, row.id));
    else await this.db.insert(schema.whatsappSession).values(values);
  }

  /** The signal keys, rewritten on every batch the library learns. */
  async writeKeys(keys: Record<string, Record<string, unknown>>, now = new Date()) {
    const row = await this.row();
    const values = { keysSealed: sealWith(this.sealKey, encodeAuthValue(keys)), updatedAt: now };
    if (row) await this.db.update(schema.whatsappSession).set(values).where(eq(schema.whatsappSession.id, row.id));
    else await this.db.insert(schema.whatsappSession).values(values);
  }

  /** The row, or undefined when nothing has ever been paired. */
  async row(): Promise<Row | undefined> {
    const [row] = await this.db.select().from(schema.whatsappSession).limit(1);
    return row;
  }

  /** The current state as the console reads it. */
  async state(now = new Date()): Promise<WhatsAppSessionView> {
    return this.view(await this.row(), now);
  }

  /**
   * Asks the process that owns the socket to start pairing.
   *
   * Written as a timestamp rather than a call: the api cannot reach into the worker, so it leaves a
   * request and the worker answers it by writing the code back sealed. Idempotent while a request is
   * already in flight, so a console polling on open does not start a new pairing every second.
   */
  async requestPair(now = new Date()) {
    const row = await this.row();
    if (row?.qrSealed && row.qrExpiresAt && row.qrExpiresAt.getTime() > now.getTime()) return this.view(row, now);
    if (row) {
      await this.db
        .update(schema.whatsappSession)
        .set({ pairRequestedAt: now, updatedAt: now })
        .where(eq(schema.whatsappSession.id, row.id));
    } else {
      await this.db.insert(schema.whatsappSession).values({ pairRequestedAt: now, updatedAt: now });
    }
    return this.state(now);
  }

  /** Seals a code the socket produced. Called by the process that owns the socket. */
  async writeQr(imageDataUrl: string, expiresAt: Date, now = new Date()) {
    const row = await this.row();
    // Writing a code answers the pairing request: the request was "give me something to scan", and this is
    // it. Leaving the timestamp behind would make every console show an outstanding request forever.
    const values = { qrSealed: sealWith(this.sealKey, imageDataUrl), qrExpiresAt: expiresAt, pairRequestedAt: null, updatedAt: now };
    if (row) await this.db.update(schema.whatsappSession).set(values).where(eq(schema.whatsappSession.id, row.id));
    else await this.db.insert(schema.whatsappSession).values(values);
  }

  /** The socket is alive: one beat, and the console can read LINKED again without a reconnect of its own. */
  async heartbeat(now = new Date()) {
    const row = await this.row();
    if (!row) return;
    await this.db.update(schema.whatsappSession).set({ heartbeatAt: now, updatedAt: now }).where(eq(schema.whatsappSession.id, row.id));
  }

  /**
   * A person asked for the link to be dropped.
   *
   * Written as a timestamp for the same reason pairing is: the api cannot reach into the worker, so it
   * leaves the request on the row and the process that owns the socket answers it. The state does not
   * change here - the console keeps drawing what is true until the socket has actually logged out.
   */
  async requestUnlink(now = new Date()) {
    const row = await this.row();
    if (row) {
      await this.db
        .update(schema.whatsappSession)
        .set({ unlinkRequestedAt: now, updatedAt: now })
        .where(eq(schema.whatsappSession.id, row.id));
    } else {
      await this.db.insert(schema.whatsappSession).values({ unlinkRequestedAt: now, updatedAt: now });
    }
    return this.state(now);
  }

  /**
   * Forget the link: credentials, keys, the number and every in-flight code.
   *
   * Called after WhatsApp has been told, or when WhatsApp itself ended the link. Nothing is left behind
   * that could make a screen say LINKED about a number this deployment can no longer reach.
   */
  async clearLink(now = new Date(), reason?: string) {
    const row = await this.row();
    if (!row) return;
    await this.db
      .update(schema.whatsappSession)
      .set({
        credsSealed: null,
        keysSealed: null,
        phoneNumber: null,
        linkedAt: null,
        heartbeatAt: null,
        qrSealed: null,
        qrExpiresAt: null,
        pairRequestedAt: null,
        unlinkRequestedAt: null,
        updatedAt: now,
      })
      .where(eq(schema.whatsappSession.id, row.id));
    if (reason) writeLine(serviceName('zmarketeer-worker'), 'INFO', 'whatsapp.link_cleared', { at: now.toISOString(), reason });
  }

  /** The link completed: the credentials, the number and the moment, all from the socket. */
  async markLinked(creds: unknown, phoneNumber: string, now = new Date()) {
    const row = await this.row();
    const values = {
      credsSealed: sealWith(this.sealKey, encodeAuthValue(creds)),
      phoneNumber,
      linkedAt: now,
      heartbeatAt: now,
      qrSealed: null,
      qrExpiresAt: null,
      pairRequestedAt: null,
      updatedAt: now,
    };
    if (row) await this.db.update(schema.whatsappSession).set(values).where(eq(schema.whatsappSession.id, row.id));
    else await this.db.insert(schema.whatsappSession).values(values);
  }
}
