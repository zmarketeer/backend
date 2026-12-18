import { Buffer } from 'node:buffer';
import { initAuthCreds } from '@whiskeysockets/baileys';
import { describe, expect, it } from 'vitest';
import { decodeAuthValue, encodeAuthValue } from '../src/modules/whatsapp/whatsapp-auth-codec.js';

/**
 * What the WhatsApp credentials owe the socket: the same bytes back.
 *
 * The link is a private key. It goes into a sealed column as text and comes back out on the next
 * connection, so anything the text loses is lost from the link: on 18 Dec 2026 a scan succeeded, the
 * credentials were saved through a plain `JSON.stringify`, and every reconnect after that failed with
 * "Incorrect private key length" because the keys came back as objects rather than bytes.
 */
describe('whatsapp auth storage', () => {
  it('gives back every credential byte it was handed', () => {
    const credentials = initAuthCreds();

    const restored = decodeAuthValue<typeof credentials>(encodeAuthValue(credentials));

    expect(Buffer.isBuffer(restored.noiseKey.private)).toBe(true);
    expect([...restored.noiseKey.private]).toEqual([...credentials.noiseKey.private]);
    expect([...restored.signedIdentityKey.private]).toEqual([...credentials.signedIdentityKey.private]);
    expect([...restored.signedIdentityKey.public]).toEqual([...credentials.signedIdentityKey.public]);
    // Everything that is not binary has to survive untouched too: the registration id, the secret, the
    // account settings. A codec that only got the buffers right would still lose the account.
    expect(restored.registrationId).toBe(credentials.registrationId);
    expect(restored.advSecretKey).toBe(credentials.advSecretKey);
    expect(restored.account).toEqual(credentials.account);
  });

  it('loads a row saved before the marker existed', () => {
    const credentials = initAuthCreds();
    // Exactly what the old code wrote: stringify, seal, and later parse. The Buffers were flattened here.
    const asStoredByTheOldCode = JSON.parse(JSON.stringify(credentials)) as typeof credentials;

    const restored = decodeAuthValue<typeof credentials>(JSON.stringify(asStoredByTheOldCode));

    // This is the whole point of reading the old shape: a number that is already linked comes back
    // without being scanned a second time.
    expect(Buffer.isBuffer(restored.noiseKey.private)).toBe(true);
    expect([...restored.noiseKey.private]).toEqual([...credentials.noiseKey.private]);
  });

  it('carries a byte array that has no JSON form of its own', () => {
    const bytes = new Uint8Array([1, 2, 3, 250]);

    const restored = decodeAuthValue<{ bytes: Buffer }>(encodeAuthValue({ bytes }));

    // Without the encoder this arrives as `{"0":1,"1":2,...}` - an object, not bytes, and the library
    // refuses a key of that length.
    expect(Buffer.isBuffer(restored.bytes)).toBe(true);
    expect([...restored.bytes]).toEqual([1, 2, 3, 250]);
  });

  it('keeps a signal key pair binary through the keys column', () => {
    const keys = {
      'pre-key': {
        '1': { private: Buffer.from([7, 7, 7]), public: Buffer.from([8, 8, 8]) },
      },
      session: { '201000000000.1': { rootKey: Buffer.from([9, 9]), indexInfo: { baseKey: Buffer.from([4, 4]) } } },
    };

    const restored = decodeAuthValue<typeof keys>(encodeAuthValue(keys));

    expect(Buffer.isBuffer(restored['pre-key']['1']!.private)).toBe(true);
    expect([...restored['pre-key']['1']!.private]).toEqual([7, 7, 7]);
    expect(Buffer.isBuffer(restored.session['201000000000.1']!.indexInfo.baseKey)).toBe(true);
  });
});
