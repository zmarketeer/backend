import { createHash, randomBytes } from 'node:crypto';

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
