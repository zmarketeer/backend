/**
 * The lock every container takes before it touches the schema. Two containers start on every deploy (api and
 * worker), and either of them may be the first one up, so the lock is what makes "migrate, then serve" safe
 * without a dependency edge between them.
 *
 * The number is arbitrary but must never change: it is the identity of this application's migration lock inside
 * the database's advisory lock space, and two images have to agree on it while a deploy replaces one with the
 * other. A test holds the value in place.
 */
export const MIGRATION_LOCK_KEY = 0x5a4d4d47; // 'ZMMG'

/** How long a container waits for another container's migration before giving up loudly. */
export const MIGRATION_LOCK_WAIT_MS = 120_000;
