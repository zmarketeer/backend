import { describe, expect, it } from 'vitest';

import { InstagramAdapter, parseInstagramPostUrl } from '../src/modules/social/adapters/instagram.adapter.js';
import type { AccountGrant } from '../src/modules/social/platform.js';
import type { ScrapeOutcome, ScraperClient } from '../src/modules/social/scraper.client.js';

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

/**
 * The adapter is given the pool's client, so the key never comes from this file's environment. These
 * cases hand it a client that answers the way the provider would, and record what it was asked for.
 */
function clientReturning(outcome: ScrapeOutcome) {
  const calls: { job: string; url: string; body: unknown; headers: Record<string, string> }[] = [];
  const client = {
    postJson: async (request: { job: string; url: string; body?: unknown; headers: (secret: string) => Record<string, string> }) => {
      calls.push({ job: request.job, url: request.url, body: request.body, headers: request.headers('test-secret') });
      return outcome;
    },
  } as unknown as ScraperClient;
  return { client, calls };
}

const ok = (body: unknown): ScrapeOutcome => ({ ok: true, body, keyId: 'apify-1', pool: 'instagram-profile', durationMs: 120 });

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
    const { client, calls } = clientReturning(ok([
      { username: 'zmarketeer', followersCount: 8123, profilePicUrl: 'https://cdn.test/a.jpg', profilePicUrlHD: 'https://cdn.test/a-hd.jpg' },
    ]));

    const result = await new InstagramAdapter(client).fetchAccountMetrics(grant);
    // The job is named and the actor URL is the provider's: which account pays for the call is the
    // pool's decision, and the key arrives as an auth header from there rather than from this adapter.
    expect(calls[0]?.job).toBe('instagram-profile');
    expect(calls[0]?.url).toContain('apify~instagram-scraper');
    expect(calls[0]?.headers.Authorization).toBe('Bearer test-secret');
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
    const { client } = clientReturning(ok([]));
    const result = await new InstagramAdapter(client).fetchAccountMetrics(grant);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('NOT_AUTHORIZED');
    expect(result.retryable).toBe(false);
  });
});

describe('the post reading', () => {
  it('reads likes, comments and plays, and keeps views null on a photo', async () => {
    const { client } = clientReturning(ok([
      { shortCode: 'Cx1y2Z3abc', url: 'https://www.instagram.com/p/Cx1y2Z3abc/', likesCount: 412, commentsCount: 17, timestamp: '2026-12-01T10:00:00.000Z' },
    ]));
    const result = await new InstagramAdapter(client).fetchPostMetrics(grant, { externalId: 'Cx1y2Z3abc' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.reading.likes).toBe(412);
    expect(result.reading.comments).toBe(17);
    expect(result.reading.views).toBeNull();
    expect(result.reading.publishedAt?.toISOString()).toBe('2026-12-01T10:00:00.000Z');
  });

  it('calls a post the scraper did not return not found, not zero', async () => {
    const { client } = clientReturning(ok([]));
    const result = await new InstagramAdapter(client).fetchPostMetrics(grant, { externalId: 'Cx1y2Z3abc' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('POST_NOT_FOUND');
  });
});

describe('failures are typed, never thrown', () => {
  it('is unconfigured with no client, and never calls the provider', async () => {
    const adapter = new InstagramAdapter();
    expect(adapter.isConfigured()).toBe(false);
    const result = await adapter.fetchAccountMetrics(grant);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('NOT_CONFIGURED');
  });

  it('maps a ceiling to RATE_LIMITED and retryable, and a refused key to NOT_AUTHORIZED', async () => {
    const limited = await new InstagramAdapter(
      clientReturning({ ok: false, code: 'RATE_LIMITED', detail: 'apify refused key apify-1 with 429', retryable: true }).client,
    ).fetchAccountMetrics(grant);
    expect(limited.ok).toBe(false);
    if (!limited.ok) {
      expect(limited.code).toBe('RATE_LIMITED');
      expect(limited.retryable).toBe(true);
    }

    const refused = await new InstagramAdapter(
      clientReturning({ ok: false, code: 'NOT_AUTHORIZED', detail: 'apify rejected key apify-1 with 401', retryable: false }).client,
    ).fetchAccountMetrics(grant);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.code).toBe('NOT_AUTHORIZED');
  });

  it('reports an empty pool as not configured rather than as a platform failure', async () => {
    const result = await new InstagramAdapter(
      clientReturning({ ok: false, code: 'NO_KEY', detail: 'every key is resting', retryable: true }).client,
    ).fetchAccountMetrics(grant);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('NOT_CONFIGURED');
  });
});
