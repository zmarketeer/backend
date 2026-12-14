import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { InstagramAdapter, parseInstagramPostUrl } from '../src/modules/social/adapters/instagram.adapter.js';
import type { AccountGrant } from '../src/modules/social/platform.js';

/**
 * The Instagram adapter reads a public profile through Apify's scraper, because Instagram publishes
 * nothing an unauthenticated read can use. These cases pin the three things that make the reading
 * trustworthy: the fields come from the provider's own item, a post the scraper does not return is
 * "not found" rather than a zero, and a failure is a typed result carrying the reason.
 */
const grant: AccountGrant = {
  platform: 'INSTAGRAM',
  externalAccountId: 'zmarketeer',
  handle: '@zmarketeer',
  accessToken: '',
  refreshToken: null,
  expiresAt: null,
  scopes: [],
};

function reply(body: unknown, status = 200) {
  return (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
}

beforeEach(() => {
  process.env.APIFY_TOKEN = 'test-token';
});

afterEach(() => {
  delete process.env.APIFY_TOKEN;
  vi.unstubAllGlobals();
});

describe('a post URL', () => {
  it('parses the four shapes Instagram uses and refuses everything else', () => {
    expect(parseInstagramPostUrl('https://www.instagram.com/p/Cx1y2Z3abc/')).toEqual({ externalId: 'Cx1y2Z3abc' });
    expect(parseInstagramPostUrl('https://instagram.com/reel/Cx1y2Z3abc')).toEqual({ externalId: 'Cx1y2Z3abc' });
    expect(parseInstagramPostUrl('https://www.instagram.com/reels/Cx1y2Z3abc/')).toEqual({ externalId: 'Cx1y2Z3abc' });
    expect(parseInstagramPostUrl('https://www.instagram.com/tv/Cx1y2Z3abc/')).toEqual({ externalId: 'Cx1y2Z3abc' });
    expect(parseInstagramPostUrl('https://www.instagram.com/zmarketeer/')).toBeNull();
    expect(parseInstagramPostUrl('https://www.instagram.com/stories/zmarketeer/123/')).toBeNull();
    expect(parseInstagramPostUrl('https://example.com/p/Cx1y2Z3abc/')).toBeNull();
    expect(parseInstagramPostUrl('not a url')).toBeNull();
  });
});

describe('the account reading', () => {
  it('takes followers and the avatar from the profile item, and leaves the averages null', async () => {
    const fetchSpy = vi.fn().mockImplementation(reply([
      { username: 'zmarketeer', followersCount: 8123, profilePicUrl: 'https://cdn.test/a.jpg', profilePicUrlHD: 'https://cdn.test/a-hd.jpg' },
    ]));
    vi.stubGlobal('fetch', fetchSpy);

    const result = await new InstagramAdapter().fetchAccountMetrics(grant);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.reading.followers).toBe(8123);
    expect(result.reading.avatarUrl).toBe('https://cdn.test/a-hd.jpg');
    // The profile read publishes no per-post averages; null is the honest answer, zero is not.
    expect(result.reading.avgViews).toBeNull();
    expect(result.reading.avgLikes).toBeNull();

    // Traceable: which route answered, when, and the provider's own item.
    expect(result.provenance?.strategy).toBe('apify-instagram-scraper');
    expect(result.provenance?.fetchedAt).toBeInstanceOf(Date);
    expect(result.provenance?.raw).toMatchObject({ followersCount: 8123 });
  });

  it('says the profile was not read rather than reporting zero followers', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(reply([])));
    const result = await new InstagramAdapter().fetchAccountMetrics(grant);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('NOT_AUTHORIZED');
    expect(result.retryable).toBe(false);
  });
});

describe('the post reading', () => {
  it('reads likes, comments and plays, and keeps views null on a photo', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(
        reply([
          { shortCode: 'Cx1y2Z3abc', url: 'https://www.instagram.com/p/Cx1y2Z3abc/', likesCount: 412, commentsCount: 17, timestamp: '2026-12-01T10:00:00.000Z' },
        ]),
      ),
    );
    const result = await new InstagramAdapter().fetchPostMetrics(grant, { externalId: 'Cx1y2Z3abc' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.reading.likes).toBe(412);
    expect(result.reading.comments).toBe(17);
    expect(result.reading.views).toBeNull();
    expect(result.reading.publishedAt?.toISOString()).toBe('2026-12-01T10:00:00.000Z');
  });

  it('calls a post the scraper did not return not found, not zero', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(reply([])));
    const result = await new InstagramAdapter().fetchPostMetrics(grant, { externalId: 'Cx1y2Z3abc' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('POST_NOT_FOUND');
  });
});

describe('failures are typed, never thrown', () => {
  it('is unconfigured without a token, and never calls the provider', async () => {
    delete process.env.APIFY_TOKEN;
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const adapter = new InstagramAdapter();
    expect(adapter.isConfigured()).toBe(false);
    const result = await adapter.fetchAccountMetrics(grant);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('NOT_CONFIGURED');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('maps a ceiling to RATE_LIMITED and retryable, and a refused token to NOT_AUTHORIZED', async () => {
    const adapter = new InstagramAdapter();
    vi.stubGlobal('fetch', vi.fn().mockImplementation(reply({ error: 'rate' }, 429)));
    const limited = await adapter.fetchAccountMetrics(grant);
    expect(limited.ok).toBe(false);
    if (!limited.ok) {
      expect(limited.code).toBe('RATE_LIMITED');
      expect(limited.retryable).toBe(true);
    }

    vi.stubGlobal('fetch', vi.fn().mockImplementation(reply({ error: 'nope' }, 401)));
    const refused = await adapter.fetchAccountMetrics(grant);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.code).toBe('NOT_AUTHORIZED');
  });

  it('never puts the token in a failure detail', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(reply({ error: 'boom' }, 500)));
    const result = await new InstagramAdapter().fetchAccountMetrics(grant);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.detail).not.toContain('test-token');
  });
});
