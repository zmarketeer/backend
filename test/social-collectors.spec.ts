import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountCollectorService } from '../src/modules/social/account-collector.service.js';
import { YouTubeAdapter } from '../src/modules/social/adapters/youtube.adapter.js';
import type { SocialSpendService } from '../src/modules/social/spend.service.js';
import { PostCollectorService } from '../src/modules/social/post-collector.service.js';
import type {
  AccountGrant,
  AccountReading,
  AdapterCapabilities,
  PlatformAdapter,
  PostReading,
  PostRef,
  PullResult,
  SocialPlatform,
} from '../src/modules/social/platform.js';
import { AdapterOrchestrator } from '../src/modules/social/orchestrator.js';
import { PlatformRegistry } from '../src/modules/social/registry.js';

/**
 * The extensibility claim, tested rather than asserted: both collectors serve a platform that no
 * collector file mentions, and the only thing that had to exist for it was an adapter plus one
 * registry entry. If either collector ever grows a per-platform branch, the TikTok case below stops
 * being served and this suite goes red.
 */

const grantFor = (platform: SocialPlatform, handle = 'creator'): AccountGrant => ({
  platform,
  externalAccountId: `${platform}-1`,
  handle,
  accessToken: 'token',
  refreshToken: 'refresh',
  expiresAt: null,
  scopes: [],
});

/** A platform registered only by this test: nothing in src/ knows it exists. */
class StubAdapter implements PlatformAdapter {
  readonly platform: SocialPlatform;
  readonly strategy: string;
  readonly priority: number;
  readonly capabilities: AdapterCapabilities;
  readonly calls: string[] = [];
  postMetricsCalls = 0;

  constructor(
    platform: SocialPlatform,
    capabilities: Partial<AdapterCapabilities> = {},
    private readonly failure?: { code: 'RATE_LIMITED'; detail: string },
    strategy = `${platform.toLowerCase()}-stub`,
    priority = 10,
  ) {
    this.platform = platform;
    this.strategy = strategy;
    this.priority = priority;
    this.capabilities = {
      accountMetrics: true,
      postMetrics: true,
      postMetricFields: ['views', 'likes'],
      oauth: true,
      ...capabilities,
    };
  }

  isConfigured(): boolean {
    return true;
  }

  authorizeUrl(): string {
    return `https://example.test/${this.platform}/authorize`;
  }

  async exchangeCode(): Promise<PullResult<{ grant: AccountGrant }>> {
    return { ok: true, grant: grantFor(this.platform) };
  }

  async refresh(grant: AccountGrant): Promise<PullResult<{ grant: AccountGrant }>> {
    return { ok: true, grant };
  }

  async fetchAccountMetrics(): Promise<PullResult<{ reading: AccountReading }>> {
    this.calls.push('account');
    if (this.failure) return { ok: false, ...this.failure, retryable: true };
    return { ok: true, reading: { followers: 1200, avatarUrl: null, avgViews: 300, avgLikes: 40, avgComments: 5 } };
  }

  async fetchPostMetrics(_grant: AccountGrant, post: PostRef): Promise<PullResult<{ reading: PostReading }>> {
    this.postMetricsCalls += 1;
    return {
      ok: true,
      reading: { views: 900, likes: 60, comments: null, canonicalUrl: `https://example.test/${post.externalId}`, publishedAt: null },
    };
  }

  parsePostUrl(url: string): PostRef | null {
    const prefix = `https://example.test/${this.platform}/`;
    return url.startsWith(prefix) ? { externalId: url.slice(prefix.length) } : null;
  }
}

const registryOf = (...adapters: PlatformAdapter[]) => new PlatformRegistry(adapters);
const accountsOf = (registry: PlatformRegistry) => new AccountCollectorService(new AdapterOrchestrator(registry), registry);
// These adapters are not metered, so the collector never reaches for the ceiling: the metered post read
// has its own spec, with a provider that bills.
const postsOf = (registry: PlatformRegistry) =>
  new PostCollectorService(new AdapterOrchestrator(registry), registry, null as unknown as SocialSpendService);

describe('platform registry', () => {
  it('serves every registered platform to both collectors without either collector naming it', async () => {
    const stub = new StubAdapter('TIKTOK');
    const registry = registryOf(new YouTubeAdapter(), stub);
    const accounts = accountsOf(registry);
    const posts = postsOf(registry);

    const account = await accounts.collect(grantFor('TIKTOK', 'creator_9_tiktok'));
    expect(account).toMatchObject({ platform: 'TIKTOK', ok: true, reading: { followers: 1200 } });

    const post = await posts.collect('https://example.test/TIKTOK/video-42', grantFor('TIKTOK'));
    expect(post).toMatchObject({ platform: 'TIKTOK', externalId: 'video-42', ok: true, reading: { views: 900 } });
    expect(stub.calls).toEqual(['account']);
    expect(stub.postMetricsCalls).toBe(1);
  });

  it('names the platform when nothing serves it, instead of returning nothing', () => {
    const registry = registryOf(new YouTubeAdapter());
    expect(() => registry.get('LINKEDIN')).toThrow(/No social adapter is registered for platform LINKEDIN/);
    expect(registry.has('LINKEDIN')).toBe(false);
  });

  it('refuses two adapters claiming the same platform', () => {
    expect(() => registryOf(new StubAdapter('X'), new StubAdapter('X'))).toThrow(/same platform/);
  });
});

describe('failure surfacing', () => {
  it('returns the platform reason next to the row instead of throwing, and never a zero', async () => {
    const stub = new StubAdapter('SNAPCHAT', {}, { code: 'RATE_LIMITED', detail: 'quota spent' });
    const accounts = accountsOf(registryOf(stub));

    const result = await accounts.collect(grantFor('SNAPCHAT'));
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ platform: 'SNAPCHAT', failure: { code: 'RATE_LIMITED', detail: 'quota spent', retryable: true } });
    expect(result).not.toHaveProperty('reading');
  });

  it('refuses a capability a platform does not claim, before calling it', async () => {
    const stub = new StubAdapter('INSTAGRAM', { postMetrics: false });
    const posts = postsOf(registryOf(stub));

    const result = await posts.collect('https://example.test/INSTAGRAM/post-1', grantFor('INSTAGRAM'));
    expect(result).toMatchObject({ ok: false, failure: { code: 'UNSUPPORTED' } });
    expect(stub.postMetricsCalls).toBe(0);
  });

  it('reports a URL no platform claims rather than filing it under the grant platform', async () => {
    const posts = postsOf(registryOf(new YouTubeAdapter()));
    const result = await posts.collect('https://www.tiktok.com/@a/video/1', grantFor('YOUTUBE'));
    expect(result).toMatchObject({ ok: false, externalId: null, failure: { code: 'UNSUPPORTED' } });
    expect(posts.fieldsFor('https://www.tiktok.com/@a/video/1')).toEqual([]);
  });

  it('lets one bad grant fail without stopping the sweep', async () => {
    const bad = new StubAdapter('X', {}, { code: 'RATE_LIMITED', detail: 'quota spent' });
    const good = new StubAdapter('TIKTOK');
    const accounts = accountsOf(registryOf(bad, good));

    const results = await accounts.collectAll([grantFor('X'), grantFor('TIKTOK')]);
    expect(results.map((r) => [r.platform, r.ok])).toEqual([
      ['X', false],
      ['TIKTOK', true],
    ]);
  });
});

describe('youtube adapter', () => {
  const saved = { id: process.env.GOOGLE_CLIENT_ID, secret: process.env.GOOGLE_CLIENT_SECRET };

  beforeEach(() => {
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (saved.id === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = saved.id;
    if (saved.secret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
    else process.env.GOOGLE_CLIENT_SECRET = saved.secret;
  });

  const configure = () => {
    process.env.GOOGLE_CLIENT_ID = 'client-id';
    process.env.GOOGLE_CLIENT_SECRET = 'client-secret';
  };

  it('parses the three URL shapes a submitted post arrives in, and refuses other platforms', () => {
    const youtube = new YouTubeAdapter();
    expect(youtube.parsePostUrl('https://www.youtube.com/watch?v=Iocnv89u3RM&t=4s')).toEqual({ externalId: 'Iocnv89u3RM' });
    expect(youtube.parsePostUrl('https://youtu.be/Iocnv89u3RM?si=abc')).toEqual({ externalId: 'Iocnv89u3RM' });
    expect(youtube.parsePostUrl('https://m.youtube.com/shorts/AbCdEf12345')).toEqual({ externalId: 'AbCdEf12345' });
    expect(youtube.parsePostUrl('https://www.tiktok.com/@a/video/1')).toBeNull();
    expect(youtube.parsePostUrl('not a url')).toBeNull();
  });

  it('says it is unconfigured instead of pretending, and asks for read-only scopes when it is', async () => {
    const youtube = new YouTubeAdapter();
    expect(youtube.isConfigured()).toBe(false);
    const accounts = accountsOf(registryOf(youtube));
    const result = await accounts.collect(grantFor('YOUTUBE'));
    expect(result).toMatchObject({ ok: false, failure: { code: 'NOT_CONFIGURED', retryable: false } });

    configure();
    const url = new URL(youtube.authorizeUrl({ state: 's1', redirectUri: 'https://api.oktomart.com/v1/social/youtube/callback' }));
    expect(url.searchParams.get('scope')).toContain('youtube.readonly');
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('state')).toBe('s1');
  });

  it('reads a video\'s statistics from the parsed id and keeps unpublished figures null', async () => {
    configure();
    const fetchMock = vi.fn(async (_url: string | URL) =>
      new Response(
        JSON.stringify({
          items: [{ statistics: { viewCount: '4120', likeCount: '310' }, snippet: { publishedAt: '2026-12-01T10:00:00Z' } }],
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const posts = postsOf(registryOf(new YouTubeAdapter()));
    const result = await posts.collect('https://youtu.be/Iocnv89u3RM', grantFor('YOUTUBE'));
    expect(result).toMatchObject({
      platform: 'YOUTUBE',
      externalId: 'Iocnv89u3RM',
      ok: true,
      reading: { views: 4120, likes: 310, comments: null, canonicalUrl: 'https://www.youtube.com/watch?v=Iocnv89u3RM' },
    });
    expect(String(fetchMock.mock.calls[0][0])).toContain('id=Iocnv89u3RM');
  });

  it('reports a video the platform does not have as POST_NOT_FOUND', async () => {
    configure();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ items: [] }), { status: 200 })));

    const posts = postsOf(registryOf(new YouTubeAdapter()));
    const result = await posts.collect('https://www.youtube.com/watch?v=Iocnv89u3RM', grantFor('YOUTUBE'));
    expect(result).toMatchObject({ ok: false, failure: { code: 'POST_NOT_FOUND', retryable: false } });
  });

  it('maps a revoked grant and an exhausted quota to distinct codes', async () => {
    configure();
    const posts = postsOf(registryOf(new YouTubeAdapter()));

    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })));
    expect(await posts.collect('https://youtu.be/abc', grantFor('YOUTUBE'))).toMatchObject({
      ok: false,
      failure: { code: 'NOT_AUTHORIZED', retryable: false },
    });

    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 429 })));
    expect(await posts.collect('https://youtu.be/abc', grantFor('YOUTUBE'))).toMatchObject({
      ok: false,
      failure: { code: 'RATE_LIMITED', retryable: true },
    });
  });
});
