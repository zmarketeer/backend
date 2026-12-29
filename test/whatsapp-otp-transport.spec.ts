import { describe, expect, it } from 'vitest';
import { WhatsAppQueueTransport } from '../src/modules/auth/otp/whatsapp-queue.transport.js';
import { WhatsAppAllowlist } from '../src/modules/whatsapp/whatsapp-allowlist.js';
import type { WhatsAppOtpJob } from '../src/modules/whatsapp/whatsapp-otp-dispatch.service.js';

/**
 * The transport that carries a login code over the platform's own WhatsApp line, at its edges.
 *
 * The rule the card sets is that nothing may be reported as sent when it was not, so these are the ways a send
 * is not a send: the line is down, the worker says it failed, and the worker says nothing at all. Each one has
 * to throw, because throwing is what makes the dispatcher try email and what makes the answer name the channel
 * that actually carried the code.
 *
 * The storage rule is the reason this transport exists at all, and it is checked in the flow test rather than
 * here: this class has no database in reach - it holds a session reader, a line reader and one dispatch method -
 * so there is nothing here that could keep a code.
 */
const LINKED = { state: () => Promise.resolve({ state: 'LINKED' }) };
const conversations = { defaultLine: () => Promise.resolve('201000000000') };
/** A test number, not a person's. Nothing in this repo dials a real one. */
const TEST_NUMBER = '201000000001';
const allowed = WhatsAppAllowlist.fromConfig(TEST_NUMBER);

describe('the WhatsApp transport for a login code', () => {
  it('refuses at once when the line is not linked, and hands nothing to the worker', async () => {
    const handed: WhatsAppOtpJob[] = [];
    const transport = new WhatsAppQueueTransport(
      { state: () => Promise.resolve({ state: 'DISCONNECTED' }) } as never,
      conversations as never,
      { send: async (job) => void handed.push(job) },
      { allowlist: allowed },
    );
    await expect(transport.send(TEST_NUMBER, 'code')).rejects.toThrow(/disconnected/i);
    expect(handed).toEqual([]);
  });

  it('refuses a number the allowlist does not name, before it looks at the line', async () => {
    const handed: WhatsAppOtpJob[] = [];
    const transport = new WhatsAppQueueTransport(
      LINKED as never,
      conversations as never,
      { send: async (job) => void handed.push(job) },
      { allowlist: WhatsAppAllowlist.fromConfig('201000000999') },
    );
    await expect(transport.send(TEST_NUMBER, 'code')).rejects.toThrow(/WHATSAPP_ALLOWLIST/);
    expect(handed).toEqual([]);
  });

  it('refuses when the worker reports a failure, quoting the worker', async () => {
    const transport = new WhatsAppQueueTransport(
      LINKED as never,
      conversations as never,
      {
        send: async () => {
          throw new Error('the WhatsApp worker could not send the code: the socket is not ready');
        },
      },
      { allowlist: allowed },
    );
    await expect(transport.send(TEST_NUMBER, 'code')).rejects.toThrow(/the socket is not ready/);
  });

  it('refuses when the worker never answers, rather than claiming a send it did not see', async () => {
    const transport = new WhatsAppQueueTransport(
      LINKED as never,
      conversations as never,
      {
        send: async () => {
          throw new Error('the WhatsApp worker did not confirm the send in time, so the code was not delivered');
        },
      },
      { allowlist: allowed },
    );
    await expect(transport.send(TEST_NUMBER, 'code')).rejects.toThrow(/did not confirm/);
  });

  it('resolves only after the worker confirmed, and addresses the person\'s own number', async () => {
    const handed: WhatsAppOtpJob[] = [];
    const transport = new WhatsAppQueueTransport(
      LINKED as never,
      conversations as never,
      {
        send: async (job) => {
          handed.push(job);
          await new Promise((resolve) => setTimeout(resolve, 10));
        },
      },
      { allowlist: allowed },
    );
    await expect(transport.send(TEST_NUMBER, 'the code')).resolves.toBeUndefined();
    expect(handed).toEqual([{ to: '201000000001@s.whatsapp.net', text: 'the code' }]);
  });
});
