import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
export const randomToken = (bytes = 32) => randomBytes(bytes).toString('hex');

/**
 * Crockford's alphabet: no I, L, O or U. A code that someone reads aloud or types by hand cannot
 * then be mistyped for another character and fail for a reason the person cannot see. The
 * alphabet is 32 characters, so a byte maps to it without bias.
 */
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const readableCode = (length = 6) => {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) out += CODE_ALPHABET[bytes[i]! % CODE_ALPHABET.length];
  return out;
};

/**
 * Seals a value under a secret the caller already holds, so the database alone cannot read it.
 *
 * Used for the one thing a rotation has to remember for thirty seconds: the pair it issued. The key is
 * derived from the refresh token that was just spent, so only a caller presenting that exact token can
 * open the seal. A copy of the table is not enough to mint a session, which is the property the hashes
 * already give us everywhere else.
 */
export const sealWith = (secret: string, plaintext: string): string => {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', createHash('sha256').update(secret).digest(), iv);
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map((part) => part.toString('base64url')).join('.');
};

/** The value sealed under this secret, or null when it was sealed under another one or tampered with. */
export const openWith = (secret: string, sealed: string): string | null => {
  const [iv, tag, body] = sealed.split('.');
  if (!iv || !tag || !body) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', createHash('sha256').update(secret).digest(), Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(body, 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
};
