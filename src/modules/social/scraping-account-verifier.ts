/**
 * Checks a scraping credential against its provider before the row is written.
 *
 * A dead key that reaches the table looking healthy is worse than a key that was never added: the pool
 * will hand it out, the collector will fail, and the first person to notice is whoever reads a sweep that
 * read nothing. So adding an account makes one cheap call first, and the provider's own answer decides.
 *
 * What counts as cheap is a metadata read, not work: Apify's `GET /v2/users/me` returns the account for a
 * token and does not start an Actor, so it costs none of the plan's Actor credits. A provider with no such
 * endpoint has no verifier here, and that is stated rather than skipped - an account added on hope is the
 * thing this exists to prevent.
 *
 * RapidAPI is the exception, and it is stated rather than hidden: the host that answers Instagram has no
 * free "who am I" call, so the only way to know whether a key and its subscription work is to ask it one
 * real question. The check therefore costs one request against the plan. That is the cheapest honest
 * answer available: the alternative is an account that looks healthy and fails on its first real read,
 * which is the failure this file exists to stop. One request is also the whole of the proof - the same
 * call the collector would make, against a handle that exists.
 */

import { RAPIDAPI_DEFAULT_HOST } from './adapters/rapidapi.provider.js';

const VERIFY_TIMEOUT_MS = 15_000;

/**
 * The handle the RapidAPI check reads. `instagram` is the platform's own account: it exists, it is public, and
 * its numbers are large enough that a body carrying zeros is visibly a refusal rather than a small account.
 */
const VERIFY_HANDLE = 'instagram';

export type VerificationOutcome =
  | { ok: true; account: string | null }
  | { ok: false; code: 'REJECTED' | 'UNREACHABLE' | 'NO_VERIFIER'; detail: string };

/**
 * Providers this file can check. Apify answers with a free metadata read; RapidAPI answers only by being
 * asked a real question, which costs one request (see the note at the top).
 */
export const VERIFIABLE_PROVIDERS = ['apify', 'rapidapi'] as const;

export async function verifyScrapingSecret(
  provider: string,
  secret: string,
  fetchImpl: typeof fetch = fetch,
): Promise<VerificationOutcome> {
  if (provider === 'rapidapi') return verifyRapidApi(secret, fetchImpl);
  if (provider !== 'apify') {
    return {
      ok: false,
      code: 'NO_VERIFIER',
      detail: `No verification call is configured for ${provider}, so a key for it cannot be checked before it is saved`,
    };
  }
  let response: Response;
  try {
    response = await fetchImpl('https://api.apify.com/v2/users/me', {
      method: 'GET',
      headers: { Authorization: `Bearer ${secret}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    });
  } catch (error) {
    // Not knowing whether the key is good is not a reason to save it: the provider did not answer, so
    // neither do we.
    return { ok: false, code: 'UNREACHABLE', detail: `apify did not answer the verification call: ${(error as Error).message}` };
  }
  if (response.status === 401 || response.status === 403) {
    return { ok: false, code: 'REJECTED', detail: `apify rejected this token with ${response.status}` };
  }
  if (!response.ok) {
    return { ok: false, code: 'UNREACHABLE', detail: `apify answered the verification call with ${response.status}` };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, code: 'UNREACHABLE', detail: 'apify answered the verification call with a body that is not JSON' };
  }
  const username = (body as { data?: { username?: unknown } } | null)?.data?.username;
  return { ok: true, account: typeof username === 'string' ? username : null };
}

/**
 * One real profile read against the RapidAPI host, with the key under test.
 *
 * A wrong key and a plan that does not cover this host both answer 403, and the detail says so instead of
 * picking one: the person adding the account knows which of the two they are looking at. A 2xx whose body
 * carries no handle is not a pass either - a gateway that answers 200 with an error object would otherwise
 * be saved as a working subscription.
 */
async function verifyRapidApi(secret: string, fetchImpl: typeof fetch): Promise<VerificationOutcome> {
  const url = `https://${RAPIDAPI_DEFAULT_HOST}/ig_get_fb_profile.php?username_or_id_or_url=${encodeURIComponent(VERIFY_HANDLE)}`;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { 'x-rapidapi-key': secret, 'x-rapidapi-host': RAPIDAPI_DEFAULT_HOST, Accept: 'application/json' },
      cache: 'no-store',
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    });
  } catch (error) {
    return { ok: false, code: 'UNREACHABLE', detail: `rapidapi did not answer the verification call: ${(error as Error).message}` };
  }
  if (response.status === 401 || response.status === 403) {
    return {
      ok: false,
      code: 'REJECTED',
      detail: `rapidapi refused this key with ${response.status}: either the key is wrong or the plan does not cover ${RAPIDAPI_DEFAULT_HOST}`,
    };
  }
  if (!response.ok) {
    return { ok: false, code: 'UNREACHABLE', detail: `rapidapi answered the verification call with ${response.status}` };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, code: 'UNREACHABLE', detail: 'rapidapi answered the verification call with a body that is not JSON' };
  }
  const handle = readHandle(body);
  if (handle === null) {
    return {
      ok: false,
      code: 'REJECTED',
      detail: 'rapidapi answered 200 without a handle in the body, so this is not a working profile read',
    };
  }
  return { ok: true, account: handle };
}

/** The handle a profile read names, at the root or under `data`, since the host has answered both shapes. */
function readHandle(body: unknown): string | null {
  const holders = [body, (body as { data?: unknown } | null)?.data];
  for (const holder of holders) {
    const handle = (holder as { username?: unknown } | null)?.username;
    if (typeof handle === 'string' && handle.trim() !== '') return handle;
  }
  return null;
}
