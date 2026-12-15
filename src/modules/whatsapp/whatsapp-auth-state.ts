import { initAuthCreds, type AuthenticationCreds, type AuthenticationState, type SignalKeyStore } from '@whiskeysockets/baileys';
import type { WhatsAppSessionService } from './whatsapp-session.service.js';

/**
 * Baileys' auth state, kept in Postgres.
 *
 * The library's own `useMultiFileAuthState` writes credentials to a directory, which is the one thing
 * this deployment cannot do: the containers have no volume and are recreated on every deploy, so a file
 * would be lost on each release and the number would be logged out by every deploy - a console saying
 * "linked" against a session that died minutes earlier.
 *
 * Credentials and signal keys are stored apart because they are written on different clocks: keys change
 * constantly while messages move, credentials change when the link is made or refreshed. One blob for
 * both would rewrite the credentials on every key update.
 *
 * The library mutates `state.creds` in place, so it is a plain object handed over once, not a view.
 * `saveCreds` is what makes it survive a restart, and the socket calls it on every update.
 */
export class DbAuthState {
  private keys: Record<string, Record<string, unknown>> = {};
  private creds: AuthenticationCreds | null = null;
  private readonly store: SignalKeyStore;

  constructor(private readonly sessions: WhatsAppSessionService) {
    this.store = {
      get: async (type, ids) => {
        const bucket = this.keys[type] ?? {};
        const out: Record<string, unknown> = {};
        for (const id of ids) {
          if (bucket[id] !== undefined) out[id] = bucket[id];
        }
        return out as never;
      },
      set: async (data) => {
        // One merge on the in-memory copy and a single sealed write: the library sends small batches,
        // and a write per key would be dozens of round trips per message.
        for (const [type, values] of Object.entries(data)) {
          this.keys[type] = { ...(this.keys[type] ?? {}), ...(values as Record<string, unknown>) };
        }
        await this.sessions.writeKeys(this.keys);
      },
    };
  }

  /** What the row holds, or fresh credentials when nothing has been paired yet. */
  async load(): Promise<AuthenticationState> {
    const stored = await this.sessions.readAuth();
    this.creds = (stored.creds as AuthenticationCreds | null) ?? initAuthCreds();
    this.keys = stored.keys;
    return { creds: this.creds, keys: this.store };
  }

  /** Called by the library whenever the credentials change; this is what survives a deploy. */
  async saveCreds(): Promise<void> {
    if (this.creds) await this.sessions.writeCreds(this.creds);
  }

  /** The credentials as they stand now, for the caller that has to store the linked number with them. */
  currentCreds(): unknown {
    return this.creds;
  }

  /**
   * The number this state is registered to, once the link is open.
   *
   * Baileys reports it as `201000000000:12@s.whatsapp.net`, and the console shows a number rather than a
   * device, so the device part comes off here rather than in a screen.
   */
  registeredPhone(): string | null {
    const me = this.creds?.me as { id?: string } | undefined;
    if (!me?.id) return null;
    return me.id.split(':')[0]?.split('@')[0] ?? null;
  }
}
