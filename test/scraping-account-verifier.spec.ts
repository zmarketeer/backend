import { describe, expect, it } from 'vitest';
import { VERIFIABLE_PROVIDERS, verifyScrapingSecret } from '../src/modules/social/scraping-account-verifier.js';
import { RAPIDAPI_DEFAULT_HOST } from '../src/modules/social/adapters/rapidapi.provider.js';

/**
 * WORK.md #360: the account that a RapidAPI adapter needs before it can be switched on.
 *
 * The adapter itself was already in the build. What was missing was the door: `create` refuses an account whose
 * key could not be checked first, and RapidAPI had no check, so the provider could never be given a subscription
 * and the card could never leave In Progress. These cases hold that door open for the right keys and shut for the
 * wrong ones - and each one is a body the host really answers, not a shape invented here.
 */

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A fetch that records what it was asked and answers with one prepared response. */
function recordingFetch(response: Response | Error) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (response instanceof Error) throw response;
    return response;
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

describe('verifying a RapidAPI key before it is saved', () => {
  it('accepts a key that reads a real handle, and calls the host the collector calls', async () => {
    const { fetchImpl, calls } = recordingFetch(json(200, { username: 'instagram', followers: 700000000 }));
    const outcome = await verifyScrapingSecret('rapidapi', 'a-live-key', fetchImpl);

    expect(outcome).toEqual({ ok: true, account: 'instagram' });
    expect(calls).toHaveLength(1);
    expect(calls[0].url.startsWith(`https://${RAPIDAPI_DEFAULT_HOST}/ig_get_fb_profile.php`)).toBe(true);
    expect(calls[0].url).toContain('username_or_id_or_url=instagram');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers['x-rapidapi-key']).toBe('a-live-key');
    expect(headers['x-rapidapi-host']).toBe(RAPIDAPI_DEFAULT_HOST);
  });

  it('reads the handle under `data` too, because the host answers both shapes', async () => {
    const { fetchImpl } = recordingFetch(json(200, { data: { username: 'zmarketeer' } }));
    await expect(verifyScrapingSecret('rapidapi', 'k', fetchImpl)).resolves.toEqual({ ok: true, account: 'zmarketeer' });
  });

  it('refuses a key the host rejects, and says which two things a 403 can mean', async () => {
    const { fetchImpl } = recordingFetch(json(403, { message: 'You are not subscribed to this API.' }));
    const outcome = await verifyScrapingSecret('rapidapi', 'dead-key', fetchImpl);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe('REJECTED');
    expect(outcome.detail).toContain('403');
    expect(outcome.detail).toContain('plan does not cover');
  });

  it('treats 401 the same way, because a wrong key and an unsubscribed plan are one refusal to the caller', async () => {
    const { fetchImpl } = recordingFetch(json(401, { message: 'Invalid API key' }));
    const outcome = await verifyScrapingSecret('rapidapi', 'wrong', fetchImpl);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.code).toBe('REJECTED');
  });

  it('does not save a key on a 200 that carries no handle', async () => {
    const { fetchImpl } = recordingFetch(json(200, { error: 'rate limit reached' }));
    const outcome = await verifyScrapingSecret('rapidapi', 'k', fetchImpl);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe('REJECTED');
    expect(outcome.detail).toContain('without a handle');
  });

  it('does not save a key when the host cannot be reached', async () => {
    const { fetchImpl } = recordingFetch(new Error('ECONNREFUSED'));
    const outcome = await verifyScrapingSecret('rapidapi', 'k', fetchImpl);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.code).toBe('UNREACHABLE');
  });

  it('does not save a key on a server error', async () => {
    const { fetchImpl } = recordingFetch(json(503, { message: 'down' }));
    const outcome = await verifyScrapingSecret('rapidapi', 'k', fetchImpl);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.code).toBe('UNREACHABLE');
  });

  it('still names the providers it cannot check, rather than accepting their keys on hope', async () => {
    expect(VERIFIABLE_PROVIDERS).toContain('rapidapi');
    const { fetchImpl, calls } = recordingFetch(json(200, {}));
    const outcome = await verifyScrapingSecret('some-other-host', 'k', fetchImpl);

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.code).toBe('NO_VERIFIER');
    expect(calls).toHaveLength(0);
  });
});

describe('the apify check it already had', () => {
  it('still reads the account name from the metadata call', async () => {
    const { fetchImpl, calls } = recordingFetch(json(200, { data: { username: 'collector-account' } }));
    await expect(verifyScrapingSecret('apify', 'token', fetchImpl)).resolves.toEqual({ ok: true, account: 'collector-account' });
    expect(calls[0].url).toBe('https://api.apify.com/v2/users/me');
  });

  it('still refuses a rejected token', async () => {
    const { fetchImpl } = recordingFetch(json(401, {}));
    const outcome = await verifyScrapingSecret('apify', 'dead', fetchImpl);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.code).toBe('REJECTED');
  });
});
