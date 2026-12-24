import { describe, expect, it } from 'vitest';
import { WhatsAppOutboxTransport } from '../src/modules/auth/otp/whatsapp-outbox.transport.js';
import { WhatsAppAllowlist } from '../src/modules/whatsapp/whatsapp-allowlist.js';

/**
 * The transport that carries a login code over the platform's own WhatsApp line, at its edges.
 *
 * The rule the card sets is that nothing may be reported as sent when it was not, so these are the three ways a
 * send is not a send: the line is down, the worker says it failed, and the worker says nothing at all. Each one
 * has to throw, because throwing is what makes the dispatcher try email and what makes the answer name the
 * channel that actually carried the code.
 */
const LINKED = { state: () => Promise.resolve({ state: 'LINKED' }) };
const conversations = { defaultLine: () => Promise.resolve('201000000000') };
/** A test number, not a person's. Nothing in this repo dials a real one. */
const TEST_NUMBER = '201000000001';
const allowed = WhatsAppAllowlist.fromConfig(TEST_NUMBER);

describe('the WhatsApp transport for a login code', () => {
  it('refuses at once when the line is not linked, and writes nothing', async () => {
    let wrote = false;
    const transport = new WhatsAppOutboxTransport(
      { state: () => Promise.resolve({ state: 'DISCONNECTED' }) } as never,
      conversations as never,
      { enqueue: async () => ((wrote = true), { row: { id: 'x' } }) } as never,
      { allowlist: allowed },
    );
    await expect(transport.send(TEST_NUMBER, 'code')).rejects.toThrow(/disconnected/i);
    expect(wrote).toBe(false);
  });

  it('refuses when the worker reports a failure, quoting the worker', async () => {
    const transport = new WhatsAppOutboxTransport(
      LINKED as never,
      conversations as never,
      {
        enqueue: async () => ({ row: { id: 'row-1' } }),
        byId: async () => ({ status: 'FAILED', error: 'the socket is not ready' }),
      } as never,
      { allowlist: allowed, waitMs: 500, pollMs: 20 },
    );
    await expect(transport.send(TEST_NUMBER, 'code')).rejects.toThrow(/the socket is not ready/);
  });

  it('refuses when the worker never answers, rather than claiming a send it did not see', async () => {
    const transport = new WhatsAppOutboxTransport(
      LINKED as never,
      conversations as never,
      {
        enqueue: async () => ({ row: { id: 'row-2' } }),
        byId: async () => ({ status: 'PENDING', error: null }),
      } as never,
      { allowlist: allowed, waitMs: 200, pollMs: 20 },
    );
    await expect(transport.send(TEST_NUMBER, 'code')).rejects.toThrow(/did not confirm/);
  });

  it('returns only once the worker has confirmed the send', async () => {
    let reads = 0;
    const transport = new WhatsAppOutboxTransport(
      LINKED as never,
      conversations as never,
      {
        enqueue: async () => ({ row: { id: 'row-3' } }),
        byId: async () => (++reads < 3 ? { status: 'SENDING', error: null } : { status: 'SENT', error: null }),
      } as never,
      { allowlist: allowed, waitMs: 2_000, pollMs: 10 },
    );
    await expect(transport.send(TEST_NUMBER, 'code')).resolves.toBeUndefined();
    expect(reads).toBeGreaterThanOrEqual(3);
  });
});
