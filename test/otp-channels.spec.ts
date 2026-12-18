import { describe, expect, it } from 'vitest';
import {
  assertChannelSwitchAllowed,
  deliverOtp,
  describeAttempts,
  OtpUndeliverableError,
  type OtpChannelSettings,
  type OtpRecipient,
  type OtpSender,
} from '../src/modules/auth/otp/channels.js';
import { settingsSchemas } from '../src/modules/platform/settings.service.js';

/**
 * The login code's channel choice. The rules that matter are the unhappy ones: a channel that is on but
 * has no credentials must not be used, and nothing may be reported as sent when it was not.
 */
const allOff: OtpChannelSettings = { whatsapp: { enabled: false }, email: { enabled: false }, sms: { enabled: false } };
const to: OtpRecipient = { email: 'her@example.test', phone: '+201000000000' };

const sender = (channel: OtpSender['channel'], opts: { configured?: boolean; fails?: boolean } = {}): OtpSender & { calls: number } => {
  const state = { calls: 0 };
  return {
    channel,
    get calls() {
      return state.calls;
    },
    configured: () => opts.configured ?? true,
    send: async () => {
      state.calls += 1;
      if (opts.fails) throw new Error('provider refused');
    },
  };
};

describe('choosing the channel for a login code', () => {
  it('uses WhatsApp first when it is enabled and connected', async () => {
    const whatsapp = sender('whatsapp');
    const email = sender('email');
    const res = await deliverOtp({ senders: [whatsapp, email], settings: { ...allOff, whatsapp: { enabled: true }, email: { enabled: true } }, to, code: '1234', lifetimeMinutes: 10 });
    expect(res.channel).toBe('whatsapp');
    expect(email.calls).toBe(0);
  });

  it('falls to email when WhatsApp is enabled but not connected, and says so in the attempts', async () => {
    const whatsapp = sender('whatsapp', { configured: false });
    const email = sender('email');
    const res = await deliverOtp({ senders: [whatsapp, email], settings: { ...allOff, whatsapp: { enabled: true }, email: { enabled: true } }, to, code: '1234', lifetimeMinutes: 10 });
    expect(res.channel).toBe('email');
    expect(res.attempts[0]).toMatchObject({ channel: 'whatsapp', outcome: 'not-configured' });
  });

  it('falls through a provider that fails, rather than reporting a code that never left', async () => {
    const whatsapp = sender('whatsapp', { fails: true });
    const email = sender('email');
    const res = await deliverOtp({ senders: [whatsapp, email], settings: { ...allOff, whatsapp: { enabled: true }, email: { enabled: true } }, to, code: '1234', lifetimeMinutes: 10 });
    expect(res.channel).toBe('email');
    expect(res.attempts[0]).toMatchObject({ channel: 'whatsapp', outcome: 'send-failed' });
  });

  it('refuses instead of falling back to email when the chosen channel is not connected and email is off', async () => {
    const whatsapp = sender('whatsapp', { configured: false });
    const email = sender('email');
    const attempt = deliverOtp({ senders: [whatsapp, email], settings: { ...allOff, whatsapp: { enabled: true } }, to, code: '1234', lifetimeMinutes: 10 });
    await expect(attempt).rejects.toBeInstanceOf(OtpUndeliverableError);
    await expect(attempt).rejects.toThrow(/WhatsApp channel is not connected/);
    expect(email.calls).toBe(0);
  });

  it('never claims a send when no channel is enabled at all', async () => {
    const whatsapp = sender('whatsapp');
    const email = sender('email');
    const sms = sender('sms');
    await expect(deliverOtp({ senders: [whatsapp, email, sms], settings: allOff, to, code: '1234', lifetimeMinutes: 10 })).rejects.toBeInstanceOf(OtpUndeliverableError);
    expect(whatsapp.calls + email.calls + sms.calls).toBe(0);
  });

  it('skips a channel the person cannot be reached on', async () => {
    const email = sender('email');
    // No address for email means no send: the attempt records why, and nothing is claimed as sent.
    await expect(deliverOtp({ senders: [email], settings: { ...allOff, email: { enabled: true } }, to: { email: null, phone: '+201000000000' }, code: '1234', lifetimeMinutes: 10 })).rejects.toMatchObject({
      attempts: [{ channel: 'email', outcome: 'no-address' }],
    });
    expect(email.calls).toBe(0);
  });
});

describe('switching channels off', () => {
  it('refuses to switch off the last channel that can actually send', () => {
    // WhatsApp and SMS have no credentials, so email is the only one that works: turning it off would
    // lock everyone out of the app, including whoever would turn it back on.
    const next: OtpChannelSettings = { whatsapp: { enabled: true }, email: { enabled: false }, sms: { enabled: true } };
    expect(() => assertChannelSwitchAllowed(next, { whatsapp: false, email: true, sms: false })).toThrow(/last channel/);
  });

  it('refuses the settings write itself when every channel would be off', () => {
    // The console's save goes through this schema, so the refusal has to live there too: the guard above
    // knows which channels have credentials, the schema only knows what was typed, and a save that turns
    // all three off is wrong either way.
    const allOff = {
      codeLength: 4,
      lifetimeMinutes: 10,
      maxAttempts: 5,
      resendWaitSeconds: 60,
      channels: { whatsapp: { enabled: false }, email: { enabled: false }, sms: { enabled: false } },
    };
    expect(settingsSchemas.otp.safeParse(allOff).success).toBe(false);
    const oneOn = { ...allOff, channels: { ...allOff.channels, sms: { enabled: true } } };
    expect(settingsSchemas.otp.safeParse(oneOn).success).toBe(true);
  });

  it('allows a switch that leaves a connected channel on', () => {
    const next: OtpChannelSettings = { whatsapp: { enabled: false }, email: { enabled: true }, sms: { enabled: false } };
    expect(() => assertChannelSwitchAllowed(next, { whatsapp: false, email: true, sms: false })).not.toThrow();
  });
});

describe('the line written for a failed login', () => {
  it('names every channel and why it was skipped', () => {
    expect(
      describeAttempts([
        { channel: 'whatsapp', outcome: 'not-configured' },
        { channel: 'email', outcome: 'send-failed', detail: 'relay refused' },
      ]),
    ).toBe('WhatsApp: not-configured -> email: send-failed (relay refused)');
  });
});
