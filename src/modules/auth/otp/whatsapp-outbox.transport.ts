import { WhatsAppConversationsService } from '../../whatsapp/whatsapp-conversations.service.js';
import { WhatsAppOutboxService } from '../../whatsapp/whatsapp-outbox.service.js';
import { WhatsAppSessionService } from '../../whatsapp/whatsapp-session.service.js';
import type { WhatsAppTransport } from './senders.js';
import { WhatsAppAllowlist } from '../../whatsapp/whatsapp-allowlist.js';

/**
 * The login code's way out through the platform's own WhatsApp line.
 *
 * The socket lives in the worker, one per deployment, and the api process cannot call it - so a code is not
 * sent here, it is *asked for*: a row in the outbox, and the worker answers it. That difference matters for a
 * login code more than for a conversation, because "queued" is not "delivered" and a person is waiting for the
 * code to arrive.
 *
 * So this transport waits for the worker's answer and refuses to claim a send it did not see:
 *
 * - a line that is not LINKED refuses immediately, with the state it is in, rather than queueing a row nobody
 *   will pick up;
 * - a row the worker marks FAILED throws with the worker's own reason;
 * - a row the worker never answers times out and throws - the code is then not reported as sent, and the login
 *   flow falls through to email exactly as the card requires.
 *
 * Waiting is bounded (the caller's budget) and polling is short: the worker polls every couple of seconds, so a
 * code either lands inside a few seconds or the line is not working.
 */
export interface WhatsAppOutboxTransportOptions {
  /**
   * Who the channel may reach. Defaults to the configured list, which starts empty - so a deployment that has
   * not named a number reaches none, and the login flow falls back to email rather than dialling a person.
   */
  allowlist?: WhatsAppAllowlist;
  /** How long to wait for the worker to answer before treating the send as not delivered. */
  waitMs?: number;
  /** How often to look. */
  pollMs?: number;
}

const DEFAULT_WAIT_MS = 8_000;
const DEFAULT_POLL_MS = 200;

export class WhatsAppOutboxTransport implements WhatsAppTransport {
  constructor(
    private readonly sessions: WhatsAppSessionService,
    private readonly conversations: WhatsAppConversationsService,
    private readonly outbox: WhatsAppOutboxService,
    private readonly options: WhatsAppOutboxTransportOptions = {},
  ) {
    // Defaulted here rather than left undefined: a transport that can be constructed without a gate is a
    // transport someone will construct without one.
    this.allowlist = options.allowlist ?? WhatsAppAllowlist.fromEnv();
  }

  /** Who this channel may reach. Read once, when the transport is built. */
  private readonly allowlist: WhatsAppAllowlist;

  async send(to: string, text: string): Promise<void> {
    // The list first, before the session: a number that may not be reached must be refused for that reason
    // even when the line is down, or the log says "not linked" and the real answer - nobody allowed this
    // number - is lost.
    if (!this.allowlist.allows(to)) {
      throw new Error(`+${to.replace(/[^0-9]/g, '')} is not on WHATSAPP_ALLOWLIST, so the code was not sent`);
    }
    // The session next: a row written on a line that is not connected is a row nobody answers, and the person
    // waiting would be told a code is on its way.
    const state = await this.sessions.state();
    if (state.state !== 'LINKED') {
      throw new Error(`the WhatsApp line is ${state.state.toLowerCase()}, so no code was sent`);
    }
    const line = await this.conversations.defaultLine();
    if (!line) throw new Error('no WhatsApp line is paired, so no code was sent');

    const { row } = await this.outbox.enqueue({
      lineNumber: line,
      conversationJid: `${to.replace(/[^0-9]/g, '')}@s.whatsapp.net`,
      body: text,
      // The code itself is not in the key: a key is stored, and a stored code is a code someone can read.
      idempotencyKey: `otp:${line}:${to.replace(/[^0-9]/g, '')}:${new Date().toISOString()}`,
    });

    const waitMs = this.options.waitMs ?? DEFAULT_WAIT_MS;
    const pollMs = this.options.pollMs ?? DEFAULT_POLL_MS;
    const deadline = Date.now() + waitMs;
    for (;;) {
      const current = await this.outbox.byId(row.id);
      if (current?.status === 'SENT') return;
      if (current?.status === 'FAILED') {
        throw new Error(`the WhatsApp worker could not send the code: ${current.error ?? 'no reason given'}`);
      }
      if (Date.now() >= deadline) {
        throw new Error('the WhatsApp worker did not confirm the send in time, so the code was not delivered');
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
}
