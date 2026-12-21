import { openWith, sealWith } from '../../common/crypto.js';

/**
 * Sealing for the credentials a scrape is spent from.
 *
 * The mechanism is the one the WhatsApp credentials already use: AES-256-GCM under a key derived from
 * an environment secret, so a copy of the database is not a copy of the keys. The secret is deliberately
 * a different one - `PROVIDER_CREDENTIAL_KEY`, under its own derivation string - because the two have
 * different lifecycles and different blast radii: rotating the WhatsApp key must not re-seal every
 * scraping account, and a leak of one must not open the other.
 *
 * It is not required at boot, and that is the point. A missing key costs the scraping-account screen and
 * the metered reads, and says so when one of them is used; it must never stop the API, the worker or any
 * other feature from starting. Making it a boot requirement turns a feature nobody has switched on yet
 * into an outage, which is a shape this deployment has already paid for once.
 */
export const PROVIDER_CREDENTIAL_KEY = 'PROVIDER_CREDENTIAL_KEY';

/** Short enough to be guessable is not a key: the same floor the WhatsApp credential key uses. */
const MIN_SECRET_LENGTH = 32;

/** The key is absent or too short to be one. Thrown at the moment of use, never at boot. */
export class ProviderCredentialKeyMissing extends Error {
  readonly code = 'PROVIDER_CREDENTIAL_KEY_MISSING';

  constructor() {
    super(`${PROVIDER_CREDENTIAL_KEY} is not set, so a scraping account's credential cannot be sealed or opened`);
    this.name = 'ProviderCredentialKeyMissing';
  }
}

/** The sealing secret, or null when it is not configured. Null is a state the screens show, not an error. */
export function providerSealKey(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env[PROVIDER_CREDENTIAL_KEY];
  if (!raw || raw.trim().length < MIN_SECRET_LENGTH) return null;
  return `provider-credentials:${raw.trim()}`;
}

export const providerSealingConfigured = (env: NodeJS.ProcessEnv = process.env): boolean => providerSealKey(env) !== null;

/** Seals a credential for storage. Throws when the key is missing: a plaintext row is not a fallback. */
export function sealScrapingSecret(plaintext: string, env: NodeJS.ProcessEnv = process.env): string {
  const key = providerSealKey(env);
  if (!key) throw new ProviderCredentialKeyMissing();
  return sealWith(key, plaintext);
}

/**
 * Opens a stored credential.
 *
 * A value that will not open is not a missing key: it was sealed under a different secret, which is what
 * a restored backup or a rotated key looks like. That is said plainly rather than returned as null,
 * because the two need different fixes and only one of them is a config item.
 */
export function openScrapingSecret(sealed: string, env: NodeJS.ProcessEnv = process.env): string {
  const key = providerSealKey(env);
  if (!key) throw new ProviderCredentialKeyMissing();
  const value = openWith(key, sealed);
  if (value === null) {
    throw new Error(`this account's credential does not open with ${PROVIDER_CREDENTIAL_KEY}; it was sealed under a different key`);
  }
  return value;
}

/** How much of a credential a screen is allowed to show. The tail, and nothing else. */
export const SECRET_TAIL_LENGTH = 4;

/**
 * The last four characters of a credential, as stored beside the sealed value.
 *
 * It exists so two accounts at one provider can be told apart on a screen without opening either. The create
 * and update schemas hold a secret to a minimum of eight characters, so the tail is never the whole secret;
 * the length check is repeated here because this function is the only place that assumption is relied on.
 */
export function secretTailOf(secret: string): string | null {
  const trimmed = secret.trim();
  if (trimmed.length <= SECRET_TAIL_LENGTH) return null;
  return trimmed.slice(-SECRET_TAIL_LENGTH);
}

/** What a sealed value does when the current key is applied to it. Three states, three different fixes. */
export type SealedSecretProbe = 'OPENS' | 'DOES_NOT_OPEN' | 'KEY_MISSING';

/**
 * Tries the current key against a sealed credential without returning it.
 *
 * A list read uses this so an operator can be told which of two problems a row has: a credential sealed under
 * a key that is no longer configured (a restored backup, a rotated secret), or no sealing key at all. A screen
 * that shows a blank cell for both costs somebody a week of chasing the wrong one.
 */
export function probeScrapingSecret(sealed: string, env: NodeJS.ProcessEnv = process.env): SealedSecretProbe {
  const key = providerSealKey(env);
  if (!key) return 'KEY_MISSING';
  return openWith(key, sealed) === null ? 'DOES_NOT_OPEN' : 'OPENS';
}
