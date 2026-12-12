import type { MailService } from '../../../mail/mail.service.js';
import { label, type OtpChannel, type OtpRecipient, type OtpSender } from './channels.js';

/**
 * Email, through the mail service the platform already uses. It is the only channel that can send in
 * this deployment, so it is also the only one that will actually deliver a code today.
 *
 * `MailService.send` answers false instead of throwing when the relay refuses or the connection drops,
 * which is right for an invitation - the row exists and the log says the mail did not go - but wrong
 * for a login code, where "did not send" has to stop the chain. So a false becomes a throw here.
 */
export class EmailOtpSender implements OtpSender {
  readonly channel: OtpChannel = 'email';

  constructor(private readonly mail: MailService) {}

  configured(): boolean {
    return true;
  }

  async send(to: OtpRecipient, code: string, lifetimeMinutes: number): Promise<void> {
    if (!to.email) throw new Error('no email address');
    const sent = await this.mail.send({
      to: to.email,
      subject: 'كود الدخول',
      text: `كود الدخول الخاص بك هو ${code}. صالح لمدة ${lifetimeMinutes} دقيقة ويُستخدم مرة واحدة.`,
    });
    if (!sent) throw new Error('the mail relay did not accept the message');
  }
}

/**
 * WhatsApp, over a linked session rather than the WhatsApp Business API.
 *
 * The transport is deliberately behind `WhatsAppTransport` so it can be swapped: the user wants
 * whatsapp.js/Baileys, which is a session on a number rather than an account with a provider, and that
 * is a different lifecycle from the Business API's tokens. Nothing is installed and no number is
 * linked yet, so `configured()` is false and the dispatcher moves on - it does not pretend to send.
 */
export interface WhatsAppTransport {
  send(to: string, text: string): Promise<void>;
}

export class WhatsAppOtpSender implements OtpSender {
  readonly channel: OtpChannel = 'whatsapp';

  constructor(private readonly transport: WhatsAppTransport | null) {}

  configured(): boolean {
    return this.transport !== null;
  }

  async send(to: OtpRecipient, code: string, lifetimeMinutes: number): Promise<void> {
    if (!this.transport) throw new Error('the WhatsApp channel is not connected');
    if (!to.phone) throw new Error('no phone number');
    await this.transport.send(to.phone, `كود الدخول الخاص بك هو ${code}. صالح لمدة ${lifetimeMinutes} دقيقة.`);
  }
}

/** SMS: a provider account and a per-message cost. Nothing is configured, so it cannot send. */
export interface SmsTransport {
  send(to: string, text: string): Promise<void>;
}

export class SmsOtpSender implements OtpSender {
  readonly channel: OtpChannel = 'sms';

  constructor(private readonly transport: SmsTransport | null) {}

  configured(): boolean {
    return this.transport !== null;
  }

  async send(to: OtpRecipient, code: string, lifetimeMinutes: number): Promise<void> {
    if (!this.transport) throw new Error('the SMS channel is not connected');
    if (!to.phone) throw new Error('no phone number');
    await this.transport.send(to.phone, `كود الدخول الخاص بك هو ${code}. صالح لمدة ${lifetimeMinutes} دقيقة.`);
  }
}

export function channelLabel(channel: OtpChannel): string {
  return label(channel);
}
