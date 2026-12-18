/**
 * How a login code reaches a person, and what happens when the channel it should use cannot send.
 *
 * The user's order is WhatsApp, then email, then SMS: the first channel that is switched on in the
 * console *and* has credentials in this deployment is the one that sends. A channel that is on but not
 * configured is not a fallback and not a failure of the code - it is a channel the platform cannot use
 * yet, and the honest answer to "send me a code by WhatsApp" is a refusal that says the channel is not
 * connected, never a code reported as sent when nothing left the building. A login step that lies is
 * worse than one that is missing.
 */
export type OtpChannel = 'whatsapp' | 'email' | 'sms';

/** The order the user chose. It is a product decision, so it lives in one place and nothing reorders it. */
export const OTP_CHANNEL_PRIORITY: readonly OtpChannel[] = ['whatsapp', 'email', 'sms'];

/** What a person can be reached on. Either may be missing, which is a reason to skip that channel. */
export type OtpRecipient = { email: string | null; phone: string | null };

/** One transport. Adding a channel means adding a sender, not editing the login flow. */
export interface OtpSender {
  readonly channel: OtpChannel;
  /** Whether this deployment can send on this channel at all: credentials exist and the client is wired. */
  configured(): boolean;
  /** Deliver a code. Throwing means "not delivered", which lets the next channel try. */
  send(to: OtpRecipient, code: string, lifetimeMinutes: number): Promise<void>;
}

export type OtpSkipReason = 'disabled' | 'not-configured' | 'no-address' | 'send-failed';

export type OtpAttempt = { channel: OtpChannel; outcome: 'sent' | OtpSkipReason; detail?: string };

/** Every channel was skipped or failed. The caller turns this into a 409 with the sentence it names. */
export class OtpUndeliverableError extends Error {
  constructor(
    readonly attempts: OtpAttempt[],
    message: string,
  ) {
    super(message);
    this.name = 'OtpUndeliverableError';
  }
}

export type OtpChannelSettings = Record<OtpChannel, { enabled: boolean }>;

/**
 * Try each channel in order and return the one that actually sent.
 *
 * Every attempt is reported, including the ones that were skipped and why, so a refusal can say which
 * channels exist and what each of them is missing rather than a bare "could not send".
 */
export async function deliverOtp(input: {
  senders: OtpSender[];
  settings: OtpChannelSettings;
  to: OtpRecipient;
  code: string;
  lifetimeMinutes: number;
}): Promise<{ channel: OtpChannel; attempts: OtpAttempt[] }> {
  const { senders, settings, to, code, lifetimeMinutes } = input;
  const attempts: OtpAttempt[] = [];
  for (const channel of OTP_CHANNEL_PRIORITY) {
    const sender = senders.find((candidate) => candidate.channel === channel);
    if (!sender) continue;
    if (!settings[channel]?.enabled) {
      attempts.push({ channel, outcome: 'disabled' });
      continue;
    }
    if (!sender.configured()) {
      attempts.push({ channel, outcome: 'not-configured' });
      continue;
    }
    const address = channel === 'email' ? to.email : to.phone;
    if (!address) {
      attempts.push({ channel, outcome: 'no-address' });
      continue;
    }
    try {
      await sender.send(to, code, lifetimeMinutes);
      attempts.push({ channel, outcome: 'sent' });
      return { channel, attempts };
    } catch (err) {
      attempts.push({ channel, outcome: 'send-failed', detail: (err as Error).message });
    }
  }

  // Nothing sent. Say which channel was asked for first and what it is missing, because that is the
  // sentence the person on the screen needs: "the channel is not connected", not "try again later".
  const first = OTP_CHANNEL_PRIORITY[0];
  const firstAttempt = attempts.find((attempt) => attempt.channel === first);
  const why =
    firstAttempt?.outcome === 'not-configured'
      ? `The ${label(first)} channel is not connected, so no code was sent.`
      : `No login channel could send a code right now (${attempts.map((a) => `${label(a.channel)}: ${a.outcome}`).join(', ')}).`;
  throw new OtpUndeliverableError(attempts, why);
}

export function label(channel: OtpChannel): string {
  return channel === 'whatsapp' ? 'WhatsApp' : channel === 'sms' ? 'SMS' : 'email';
}

/**
 * Whether a settings write would leave at least one channel that can actually send.
 *
 * Switching channels off one at a time is a normal thing for an operator to do, and switching off the
 * last one that works is a way to lock every person out of the app at once - including the people who
 * would switch it back on, because they cannot log in either. So the write is refused with the reason
 * rather than accepted and discovered later.
 */
export function assertChannelSwitchAllowed(
  next: OtpChannelSettings,
  configured: Record<OtpChannel, boolean>,
): void {
  const usable = OTP_CHANNEL_PRIORITY.filter((channel) => next[channel]?.enabled && configured[channel]);
  if (usable.length === 0) {
    throw new Error(
      'This would switch off the last channel that can send a login code, and nobody could sign in to switch it back on.',
    );
  }
}

/**
 * The one line a person debugging a failed login needs: which channel was used, and why the ones before
 * it were not. It is written to the log for every attempt, not only failures, because the interesting
 * case is the one that "worked" by falling through three channels.
 */
export function describeAttempts(attempts: OtpAttempt[]): string {
  return attempts
    .map((attempt) => `${label(attempt.channel)}: ${attempt.outcome}${attempt.detail ? ` (${attempt.detail})` : ''}`)
    .join(' -> ');
}
