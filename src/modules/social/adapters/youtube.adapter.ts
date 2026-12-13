import { Injectable } from '@nestjs/common';
import {
  type AccountGrant,
  type AccountReading,
  type AdapterCapabilities,
  type PlatformAdapter,
  type PostReading,
  type PostRef,
  type PullResult,
} from '../platform.js';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const API = 'https://www.googleapis.com/youtube/v3';

type FailureCode =
  | 'NOT_CONFIGURED'
  | 'NOT_AUTHORIZED'
  | 'TOKEN_EXPIRED'
  | 'POST_NOT_FOUND'
  | 'UNSUPPORTED'
  | 'RATE_LIMITED'
  | 'PLATFORM_ERROR';

/**
 * YouTube publishes a channel avatar at five sizes, and the ones it does not have are simply absent
 * from the map rather than null, so the highest present wins and a channel with none is null. The
 * order is YouTube's own size ladder, largest first.
 */
export function bestThumbnail(thumbnails: Record<string, { url?: string }> | undefined): string | null {
  if (!thumbnails) return null;
  for (const size of ['maxres', 'standard', 'high', 'medium', 'default']) {
    const url = thumbnails[size]?.url;
    if (url) return url;
  }
  return null;
}

/** The failure half of PullResult, named here so the private helpers can return it. */
type Failure = { ok: false; code: FailureCode; detail: string; retryable: boolean };

/**
 * YouTube, the first adapter because its OAuth needs no review and it publishes the figures the
 * coverage card draws.
 *
 * Every failure is a typed result, never a thrown error, so a collector can record the reason next
 * to the row instead of leaving a card blank. Credentials come from the environment and are never
 * logged: without them the adapter reports itself unconfigured and both collectors skip it, which
 * is the honest state until a Google Cloud project exists.
 */
@Injectable()
export class YouTubeAdapter implements PlatformAdapter {
  readonly strategy = 'youtube-data-api';
  // The platform's own API, so it answers before any scraper for the same platform would.
  readonly priority = 100;
  readonly platform = 'YOUTUBE' as const;

  readonly capabilities: AdapterCapabilities = {
    accountMetrics: true,
    postMetrics: true,
    // YouTube publishes all three on a video. X hides views on the public read and Instagram
    // insights need a professional account plus app review.
    postMetricFields: ['views', 'likes', 'comments'],
    oauth: true,
  };

  private get clientId(): string | undefined {
    return process.env.GOOGLE_CLIENT_ID || undefined;
  }

  private get clientSecret(): string | undefined {
    return process.env.GOOGLE_CLIENT_SECRET || undefined;
  }

  isConfigured(): boolean {
    return Boolean(this.clientId && this.clientSecret);
  }

  authorizeUrl(input: { state: string; redirectUri: string }): string {
    if (!this.isConfigured()) {
      throw new Error('YouTube adapter is not configured: GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are required');
    }
    const params = new URLSearchParams({
      client_id: this.clientId as string,
      redirect_uri: input.redirectUri,
      response_type: 'code',
      // Read only: this product reports numbers, it never posts on an influencer's behalf.
      scope: 'https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/yt-analytics.readonly',
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      state: input.state,
    });
    return `${AUTH_URL}?${params.toString()}`;
  }

  async exchangeCode(input: { code: string; redirectUri: string }): Promise<PullResult<{ grant: AccountGrant }>> {
    const notConfigured = this.requireConfig();
    if (notConfigured) return notConfigured;
    const token = await this.postToken({ code: input.code, redirect_uri: input.redirectUri, grant_type: 'authorization_code' });
    if (!token.ok) return token;
    const channel = await this.channelFor(token.accessToken);
    if (!channel.ok) return channel;
    return {
      ok: true,
      grant: {
        platform: 'YOUTUBE',
        externalAccountId: channel.id,
        handle: channel.handle,
        accessToken: token.accessToken,
        refreshToken: token.refreshToken,
        expiresAt: token.expiresAt,
        scopes: token.scopes,
      },
    };
  }

  async refresh(grant: AccountGrant): Promise<PullResult<{ grant: AccountGrant }>> {
    const notConfigured = this.requireConfig();
    if (notConfigured) return notConfigured;
    if (!grant.refreshToken) {
      return { ok: false, code: 'TOKEN_EXPIRED', detail: 'The grant carries no refresh token, so it cannot be renewed', retryable: false };
    }
    const token = await this.postToken({ refresh_token: grant.refreshToken, grant_type: 'refresh_token' });
    if (!token.ok) return token;
    return {
      ok: true,
      grant: {
        ...grant,
        accessToken: token.accessToken,
        refreshToken: token.refreshToken ?? grant.refreshToken,
        expiresAt: token.expiresAt,
      },
    };
  }

  /** Worker A: the channel's own numbers. */
  async fetchAccountMetrics(grant: AccountGrant): Promise<PullResult<{ reading: AccountReading }>> {
    const notConfigured = this.requireConfig();
    if (notConfigured) return notConfigured;
    const res = await this.getJson(`${API}/channels?part=statistics,snippet&mine=true`, grant.accessToken);
    if (!res.ok) return res;
    const item = (
      res.body as {
        items?: { statistics?: { subscriberCount?: string }; snippet?: { thumbnails?: Record<string, { url?: string }> } }[];
      }
    ).items?.[0];
    if (!item) return { ok: false, code: 'NOT_AUTHORIZED', detail: 'The grant has no channel behind it', retryable: false };
    const subscribers = item.statistics?.subscriberCount;
    return {
      ok: true,
      reading: {
        followers: subscribers === undefined ? null : Number(subscribers),
        avatarUrl: bestThumbnail(item.snippet?.thumbnails),
        // The public read publishes no per-video average; the analytics API does, and is the next
        // step rather than a number invented here.
        avgViews: null,
        avgLikes: null,
        avgComments: null,
      },
    };
  }

  /** Worker B: one video's engagement, from the id parsed out of the submitted URL. */
  async fetchPostMetrics(grant: AccountGrant, post: PostRef): Promise<PullResult<{ reading: PostReading }>> {
    const notConfigured = this.requireConfig();
    if (notConfigured) return notConfigured;
    const res = await this.getJson(
      `${API}/videos?part=statistics,snippet&id=${encodeURIComponent(post.externalId)}`,
      grant.accessToken,
    );
    if (!res.ok) return res;
    const item = (
      res.body as {
        items?: {
          statistics?: { viewCount?: string; likeCount?: string; commentCount?: string };
          snippet?: { publishedAt?: string };
        }[];
      }
    ).items?.[0];
    if (!item) {
      return { ok: false, code: 'POST_NOT_FOUND', detail: `YouTube returned no video for ${post.externalId}`, retryable: false };
    }
    const num = (value: string | undefined) => (value === undefined ? null : Number(value));
    return {
      ok: true,
      reading: {
        views: num(item.statistics?.viewCount),
        likes: num(item.statistics?.likeCount),
        comments: num(item.statistics?.commentCount),
        canonicalUrl: `https://www.youtube.com/watch?v=${post.externalId}`,
        publishedAt: item.snippet?.publishedAt ? new Date(item.snippet.publishedAt) : null,
      },
    };
  }

  /** watch?v=, youtu.be/ and /shorts/ are the shapes a submitted URL arrives in. */
  parsePostUrl(url: string): PostRef | null {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    const host = parsed.hostname.replace(/^www\./, '').replace(/^m\./, '');
    if (host === 'youtu.be') {
      const id = parsed.pathname.split('/').filter(Boolean)[0];
      return id ? { externalId: id } : null;
    }
    if (host !== 'youtube.com') return null;
    const v = parsed.searchParams.get('v');
    if (v) return { externalId: v };
    const shorts = parsed.pathname.match(/^\/shorts\/([^/?#]+)/);
    return shorts ? { externalId: shorts[1] } : null;
  }

  private requireConfig(): Failure | null {
    if (this.isConfigured()) return null;
    return {
      ok: false,
      code: 'NOT_CONFIGURED',
      detail: 'GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are not set, so YouTube cannot be read',
      // Not retryable: retrying cannot conjure credentials, and a queue that keeps trying hides it.
      retryable: false,
    };
  }

  private async postToken(
    body: Record<string, string>,
  ): Promise<
    | { ok: true; accessToken: string; refreshToken: string | null; expiresAt: Date | null; scopes: string[] }
    | Failure
  > {
    const form = new URLSearchParams({
      ...body,
      client_id: this.clientId as string,
      client_secret: this.clientSecret as string,
    });
    try {
      const res = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form,
      });
      const json = (await res.json()) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        scope?: string;
        error?: string;
      };
      if (!res.ok || !json.access_token) {
        return {
          ok: false,
          code: res.status === 401 || json.error === 'invalid_grant' ? 'TOKEN_EXPIRED' : 'PLATFORM_ERROR',
          detail: `Google token endpoint returned ${res.status} ${json.error ?? ''}`.trim(),
          retryable: res.status >= 500,
        };
      }
      return {
        ok: true,
        accessToken: json.access_token,
        refreshToken: json.refresh_token ?? null,
        expiresAt: json.expires_in ? new Date(Date.now() + json.expires_in * 1000) : null,
        scopes: json.scope ? json.scope.split(' ') : [],
      };
    } catch (error) {
      return { ok: false, code: 'PLATFORM_ERROR', detail: `Google token request failed: ${(error as Error).message}`, retryable: true };
    }
  }

  private async getJson(url: string, accessToken: string): Promise<{ ok: true; body: unknown } | Failure> {
    try {
      const res = await fetch(url, { headers: { authorization: `Bearer ${accessToken}` } });
      if (res.status === 401 || res.status === 403) {
        return { ok: false, code: 'NOT_AUTHORIZED', detail: `YouTube returned ${res.status} for this grant`, retryable: false };
      }
      if (res.status === 429) {
        return { ok: false, code: 'RATE_LIMITED', detail: 'YouTube quota is exhausted for now', retryable: true };
      }
      if (!res.ok) {
        return { ok: false, code: 'PLATFORM_ERROR', detail: `YouTube returned ${res.status}`, retryable: res.status >= 500 };
      }
      return { ok: true, body: await res.json() };
    } catch (error) {
      return { ok: false, code: 'PLATFORM_ERROR', detail: `YouTube request failed: ${(error as Error).message}`, retryable: true };
    }
  }

  private async channelFor(accessToken: string): Promise<{ ok: true; id: string; handle: string } | Failure> {
    const res = await this.getJson(`${API}/channels?part=snippet&mine=true`, accessToken);
    if (!res.ok) return res;
    const item = (res.body as { items?: { id?: string; snippet?: { title?: string; customUrl?: string } }[] }).items?.[0];
    if (!item?.id) return { ok: false, code: 'NOT_AUTHORIZED', detail: 'The grant has no channel behind it', retryable: false };
    return { ok: true, id: item.id, handle: item.snippet?.customUrl ?? item.snippet?.title ?? item.id };
  }
}
