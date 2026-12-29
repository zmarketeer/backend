import { describe, expect, it } from 'vitest';
import { deliveryStatusFromProvider, statusMovesForward } from '../src/modules/whatsapp/whatsapp-messages.service.js';

/**
 * A status that only ever moves forward.
 *
 * WhatsApp's acknowledgements do not arrive in order: a phone that was offline delivers its DELIVERY_ACK
 * after somebody has already opened the message on another device, and a reconnect replays the server's ack.
 * A record that took the last event it saw would walk from "read" back to "sent", which is a worse answer than
 * no status at all - it tells a brand the message they saw opened was not.
 */
describe('reading the provider acknowledgement', () => {
  it('names every state the library reports', () => {
    expect(deliveryStatusFromProvider(0)).toBe('FAILED');
    expect(deliveryStatusFromProvider(1)).toBe('PENDING');
    expect(deliveryStatusFromProvider(2)).toBe('SENT');
    expect(deliveryStatusFromProvider(3)).toBe('DELIVERED');
    expect(deliveryStatusFromProvider(4)).toBe('READ');
    // A voice note that was played: WhatsApp reports 5, and "read" is the closest thing we can honestly say.
    expect(deliveryStatusFromProvider(5)).toBe('READ');
  });

  it('answers nothing for a state it cannot name, rather than inventing one', () => {
    expect(deliveryStatusFromProvider(9)).toBeNull();
    expect(deliveryStatusFromProvider(null)).toBeNull();
    expect(deliveryStatusFromProvider(undefined)).toBeNull();
  });
});

describe('applying an acknowledgement to what the row already says', () => {
  it('moves forward through the journey', () => {
    expect(statusMovesForward('PENDING', 'SENT')).toBe(true);
    expect(statusMovesForward('SENT', 'DELIVERED')).toBe(true);
    expect(statusMovesForward('DELIVERED', 'READ')).toBe(true);
  });

  it('never walks backwards when an old acknowledgement arrives late', () => {
    expect(statusMovesForward('READ', 'DELIVERED')).toBe(false);
    expect(statusMovesForward('READ', 'SENT')).toBe(false);
    expect(statusMovesForward('DELIVERED', 'PENDING')).toBe(false);
  });

  it('lifts a message that failed or was never recorded, because a later ack is better news', () => {
    expect(statusMovesForward('FAILED', 'SENT')).toBe(true);
    expect(statusMovesForward('NOT_RECORDED', 'DELIVERED')).toBe(true);
    // But a failure cannot overwrite progress that was already proved.
    expect(statusMovesForward('READ', 'FAILED')).toBe(false);
    expect(statusMovesForward('RECEIVED', 'FAILED')).toBe(false);
  });

  it('is a no-op when the same acknowledgement arrives twice', () => {
    expect(statusMovesForward('SENT', 'SENT')).toBe(false);
    expect(statusMovesForward('READ', 'READ')).toBe(false);
  });
});
