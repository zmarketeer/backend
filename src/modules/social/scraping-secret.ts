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
