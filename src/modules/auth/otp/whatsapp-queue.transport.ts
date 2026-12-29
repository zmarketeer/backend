import { WhatsAppConversationsService } from '../../whatsapp/whatsapp-conversations.service.js';
import { WhatsAppSessionService } from '../../whatsapp/whatsapp-session.service.js';
import type { WhatsAppTransport } from './senders.js';
import { WhatsAppAllowlist } from '../../whatsapp/whatsapp-allowlist.js';
import { whatsappJid, type WhatsAppOtpDispatch } from '../../whatsapp/whatsapp-otp-dispatch.service.js';

/**
 * The login code's way out through the platform's own WhatsApp line.
 *
 * The socket lives in the worker, one per deployment, and the api process cannot call it - so a code is not
 * sent here, it is handed over: a job on the queue, and the worker sends it. What changed from the outbox
 * transport this replaces is where the code sits while that happens. The outbox is a table, and a table keeps
 * what is written to it, so a login code in an outbox row is a working code anybody with a database read can
 * use for the rest of its lifetime. The queue keeps nothing: the job is removed when it finishes.
 *
 * The rules that are not about storage are the same ones, because they are the card's:
 *
 * - a line that is not LINKED refuses immediately, with the state it is in, rather than queueing work nobody
 *   will pick up;
 * - a worker that reports a failure throws with the worker's own reason;
 * - a worker that says nothing times out and throws - the code is then not reported as sent, and the login
 *   flow falls through to email exactly as the card requires.
 */
export interface WhatsAppQueueTransportOptions {
  /**
   * Who the channel may reach. Defaults to the configured list, which starts empty - so a deployment that has
   * not named a number reaches none, and the login flow falls back to email rather than dialling a person.
   */
  allowlist?: WhatsAppAllowlist;
}

export class WhatsAppQueueTransport implements WhatsAppTransport {
  constructor(
    private readonly sessions: WhatsAppSessionService,
    private readonly conversations: WhatsAppConversationsService,
    private readonly dispatch: WhatsAppOtpDispatch,
    private readonly options: WhatsAppQueueTransportOptions = {},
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
    // The session next: work queued on a line that is not connected is work nobody answers, and the person
    // waiting would be told a code is on its way.
    const state = await this.sessions.state();
    if (state.state !== 'LINKED') {
      throw new Error(`the WhatsApp line is ${state.state.toLowerCase()}, so no code was sent`);
    }
    const line = await this.conversations.defaultLine();
    if (!line) throw new Error('no WhatsApp line is paired, so no code was sent');

    // The code goes on the queue and nowhere else. No idempotency key either: it would have to be built from
    // something, and every candidate for that is either the code itself or a row that records one was sent.
    await this.dispatch.send({ to: whatsappJid(to), text });
  }
}
