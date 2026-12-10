import { Inject, Injectable, Logger } from '@nestjs/common';
import nodemailer from 'nodemailer';
import { loadConfig } from '../config.js';
import type { AppConfig } from '../config.js';

export const MAIL_TRANSPORT = 'MAIL_TRANSPORT';

/** One plain-text message. Templates live where the message is composed, not here. */
export type MailMessage = { to: string; subject: string; text: string };

/**
 * What the relay said about one message. `response` is its own acceptance line ("250 2.0.0 Ok:
 * queued as ..."), kept because a send that resolves with nothing recorded is indistinguishable
 * from a send that never left: "no failure was logged" is not evidence that a person got the mail.
 */
export type MailReceipt = { response: string; accepted: string[]; rejected: string[] };

export interface MailTransport {
  /** Resolves with the relay's receipt when the message was handed over. Throws only when it was not. */
  send(message: MailMessage, from: string): Promise<MailReceipt>;
}

/**
 * Keeps every message in memory. This is what runs when no SMTP host is configured, and what the tests
 * assert against: a build with no mail credentials still has to prove it composed the right message.
 */
export class CapturingTransport implements MailTransport {
  readonly sent: Array<MailMessage & { from: string }> = [];
  async send(message: MailMessage, from: string): Promise<MailReceipt> {
    this.sent.push({ ...message, from });
    return { response: 'captured: no SMTP host configured, nothing left the process', accepted: [message.to], rejected: [] };
  }
}

/** SMTP, through nodemailer. */
export class SmtpTransport implements MailTransport {
  private readonly transport: import('nodemailer').Transporter;

  constructor(private readonly cfg: AppConfig) {
    // Only constructed when SMTP_HOST is set (see app.module), so a deployment without credentials
    // never builds a client it will not use.
    this.transport = nodemailer.createTransport({
      host: cfg.SMTP_HOST,
      port: cfg.SMTP_PORT,
      secure: cfg.SMTP_SECURE,
      auth: cfg.SMTP_USER ? { user: cfg.SMTP_USER, pass: cfg.SMTP_PASSWORD } : undefined,
    });
  }

  async send(message: MailMessage, from: string): Promise<MailReceipt> {
    const info = await this.transport.sendMail({ from, to: message.to, subject: message.subject, text: message.text });
    // `response` is the server's own line for this transaction; the message id is the fallback for a
    // transport that answered without one.
    return {
      response: info.response?.trim() || info.messageId || 'accepted with no response line',
      accepted: (info.accepted ?? []).map(String),
      rejected: (info.rejected ?? []).map(String),
    };
  }
}

@Injectable()
export class MailService {
  private readonly log = new Logger('Mail');
  readonly capturing: CapturingTransport | null;

  constructor(@Inject(MAIL_TRANSPORT) private readonly transport: MailTransport) {
    this.capturing = transport instanceof CapturingTransport ? transport : null;
  }

  /**
   * Sends, records what the relay said, and swallows a failure after logging it. A brand inviting an
   * influencer must not lose the invitation because the mail server was down: the row exists, the app
   * shows it, and the log says the email did not go.
   *
   * The acceptance line is logged for every send, not only the failures. A relay that answers 250 for
   * one recipient and refuses another is the case a boolean hides, so a refusal comes back as false.
   */
  async send(message: MailMessage): Promise<boolean> {
    const from = loadConfig().SMTP_FROM;
    try {
      const receipt = await this.transport.send(message, from);
      if (receipt.rejected.length > 0) {
        this.log.error(`mail to ${message.to} refused by the relay for ${receipt.rejected.join(', ')}: ${receipt.response}`);
        return false;
      }
      this.log.log(`mail to ${message.to} accepted: ${receipt.response}`);
      return true;
    } catch (err) {
      this.log.error(`mail to ${message.to} failed: ${(err as Error).message}`);
      return false;
    }
  }
}
