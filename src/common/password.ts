import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

/**
 * The floor every password on this platform clears, wherever it is set: signup, the reset link, and the console
 * that sets one for a staff account. It is a number here rather than a literal in each schema because a screen
 * that accepts a weaker password than the signup form makes the floor a suggestion.
 *
 * Twelve, not eight, and length rather than character classes: NIST SP 800-63B advises against composition rules
 * (upper, lower, digit, special) because they push people towards predictable substitutions and a password on a
 * sticky note, and a long password nobody has to transform is both stronger and easier to keep. The design draws
 * four ticks; this is a deliberate divergence from that frame, recorded here so it is not mistaken for an omission.
 */
export const PASSWORD_MIN_LENGTH = 12;

/**
 * Passwords that are long enough and still worthless: the ones every list starts with.
 *
 * Short on purpose. A blocklist that tries to be complete is a file nobody reviews, and the length floor is doing
 * most of the work; these are the ones a person reaches for when a form asks for twelve characters.
 */
const COMMON_PASSWORDS = new Set([
  'password1234',
  'password12345',
  'qwertyuiop12',
  '123456789012',
  '1234567890123',
  'iloveyou1234',
  'welcome12345',
  'administrator',
  'letmein12345',
  'p@ssw0rd1234',
  'passwordpassword',
  'qwerty123456',
  'abc123456789',
  '1qaz2wsx3edc',
  'zaq12wsxcde3',
]);

/**
 * Why this password may not be set, or null when it may. The message is what the person reads, in Arabic, and it
 * names the check that failed rather than saying "weak password".
 *
 * `who` is the account it is being set on, so a password that contains the person's own name or the local part of
 * their address is refused: those are the first guesses anyone makes, and they are not a secret.
 */
export function passwordProblem(password: string, who: { email?: string | null; fullName?: string | null } = {}): string | null {
  if (password.length < PASSWORD_MIN_LENGTH) {
    return `كلمة المرور لازم تكون ${PASSWORD_MIN_LENGTH} حرفًا على الأقل.`;
  }
  // One character repeated is long and carries nothing: "aaaaaaaaaaaa" clears the floor and is the first thing tried.
  if (new Set(password).size === 1) {
    return 'كلمة المرور ما تكونش حرف واحد متكرر.';
  }
  const lower = password.toLowerCase();
  if (COMMON_PASSWORDS.has(lower)) {
    return 'كلمة المرور دي من أكثر الكلمات شيوعًا، اختار واحدة غيرها.';
  }
  const local = (who.email ?? '').split('@')[0]?.trim().toLowerCase() ?? '';
  if (local.length >= 3 && lower.includes(local)) {
    return 'كلمة المرور ما تحتويش على بريدك الإلكتروني.';
  }
  const nameParts = (who.fullName ?? '')
    .toLowerCase()
    .split(/\s+/)
    .filter((part) => part.length >= 3);
  if (nameParts.some((part) => lower.includes(part))) {
    return 'كلمة المرور ما تحتويش على اسمك.';
  }
  return null;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, saltHex, keyHex] = stored.split('$');
  if (alg !== 'scrypt' || !saltHex || !keyHex) return false;
  const expected = Buffer.from(keyHex, 'hex');
  const actual = await scrypt(password, Buffer.from(saltHex, 'hex'), expected.length);
  return timingSafeEqual(expected, actual);
}
