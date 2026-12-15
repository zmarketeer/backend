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
 */

const VERIFY_TIMEOUT_MS = 15_000;

export type VerificationOutcome =
  | { ok: true; account: string | null }
  | { ok: false; code: 'REJECTED' | 'UNREACHABLE' | 'NO_VERIFIER'; detail: string };

/** Providers with a free metadata endpoint that says whether a token is live. */
export const VERIFIABLE_PROVIDERS = ['apify'] as const;

export async function verifyScrapingSecret(
  provider: string,
  secret: string,
  fetchImpl: typeof fetch = fetch,
): Promise<VerificationOutcome> {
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
