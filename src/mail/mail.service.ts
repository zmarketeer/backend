import { Inject, Injectable, Logger } from '@nestjs/common';
import nodemailer from 'nodemailer';
import { loadConfig } from '../config.js';
import type { AppConfig } from '../config.js';

export const MAIL_TRANSPORT = 'MAIL_TRANSPORT';

/** One plain-text message. Templates live where the message is composed, not here. */
export type MailMessage = { to: string; subject: string; text: string };

export interface MailTransport {
  /** Resolves when the message was handed over. Throws only when the handover failed. */
  send(message: MailMessage, from: string): Promise<void>;
}

/**
 * Keeps every message in memory. This is what runs when no SMTP host is configured, and what the tests
 * assert against: a build with no mail credentials still has to prove it composed the right message.
 */
export class CapturingTransport implements MailTransport {
  readonly sent: Array<MailMessage & { from: string }> = [];
  async send(message: MailMessage, from: string): Promise<void> {
    this.sent.push({ ...message, from });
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

  async send(message: MailMessage, from: string): Promise<void> {
    await this.transport.sendMail({ from, to: message.to, subject: message.subject, text: message.text });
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
   * Sends, and swallows a failure after logging it. A brand inviting an influencer must not lose the
   * invitation because the mail server was down: the row exists, the app shows it, and the log says
   * the email did not go.
   */
  async send(message: MailMessage): Promise<boolean> {
    const from = loadConfig().SMTP_FROM;
    try {
      await this.transport.send(message, from);
      return true;
    } catch (err) {
      this.log.error(`mail to ${message.to} failed: ${(err as Error).message}`);
      return false;
    }
  }
}
