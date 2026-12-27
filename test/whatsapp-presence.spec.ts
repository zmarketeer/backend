import type { AuthenticationState } from '@whiskeysockets/baileys';
import { whatsappConnectOptions } from '../src/modules/whatsapp/whatsapp-socket.js';

/**
 * The line does not read as a person who never puts their phone down.
 *
 * The socket is a server process and it is connected at every hour of the day. The library's default is to
 * publish that as the account being online, to everyone in the contacts of the number that is paired, which
 * on this deployment is a real person's number. Nothing in the platform asked for that, so it is turned off
 * here and the decision is asserted rather than left to a default that a library upgrade could change.
 */
const auth = { creds: {}, keys: {} } as unknown as AuthenticationState;

describe('the WhatsApp socket presence', () => {
  it('does not mark the account online just because the socket is connected', () => {
    expect(whatsappConnectOptions(auth).markOnlineOnConnect).toBe(false);
  });

  it('still opens with the credentials it was given', () => {
    expect(whatsappConnectOptions(auth).auth).toBe(auth);
  });

  it('does not print the pairing code to the terminal', () => {
    // The code belongs on the console, sealed in the row; a terminal is not a place a person can scan from.
    expect(whatsappConnectOptions(auth).printQRInTerminal).toBe(false);
  });

  it('sets only the four options the worker relies on, so nothing else is inherited by accident', () => {
    // `logger` is one of them on purpose: the library's own default writes the paired number into the same
    // stdout the drain ships, so leaving it unset is the leak, not the safe choice.
    expect(Object.keys(whatsappConnectOptions(auth)).sort()).toEqual(['auth', 'logger', 'markOnlineOnConnect', 'printQRInTerminal']);
  });

  it('hands the library a logger of ours, so its lines go through the redaction', () => {
    const { logger } = whatsappConnectOptions(auth);
    expect(typeof logger?.child).toBe('function');
    expect(logger.level).toBe('info');
  });
});
