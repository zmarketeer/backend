import { createHash } from 'node:crypto';
import type { NormalizedPostContent } from './providers/contract.js';

/**
 * The document a coverage keeps of its own post (WORK.md items 26-27).
 *
 * One object rather than eight columns, because it is read as a whole and never queried field by field: the
 * caption, the tags she used, the accounts she mentioned, the links she pointed at, the media she published and
 * the two times. It is written once, when the post is first archived, and never rewritten - a second copy taken
 * later would describe a post that may already have changed, and the archive is evidence rather than a mirror.
 *
 * `postId` is the platform's own id for the post when the provider reports one. `media[].key` is where our copy
 * lives, and is null when that one file could not be stored: the platform's own `url` stays beside it either way,
 * so a reader can tell "we kept a copy" from "we only know where it was".
 */
export type ArchivedMediaItem = {
  url: string;
  type: 'IMAGE' | 'VIDEO' | 'UNKNOWN';
  key: string | null;
};

export type ArchivedPostSnapshot = {
  platform: string;
  postUrl: string;
  postId: string | null;
  caption: string | null;
  hashtags: string[];
  mentions: string[];
  links: string[];
  media: ArchivedMediaItem[];
  /** When the platform published it, when the platform says. ISO, so the document reads the same after a round trip. */
  publishedAt: string | null;
  /** When this copy was taken. */
  fetchedAt: string;
};

/**
 * The snapshot, given the content and the key each media item was stored under (`null` where it was not).
 *
 * The keys are passed positionally and checked against the media list rather than zipped blindly: a shorter list
 * of keys is a caller bug, and a snapshot that silently dropped a media item would be a copy that lies about what
 * the post contained.
 */
export function snapshotOf(content: NormalizedPostContent, keys: readonly (string | null)[]): ArchivedPostSnapshot {
  if (keys.length !== content.media.length) {
    throw new Error(
      `Archived snapshot needs one key per media item: ${content.media.length} media, ${keys.length} keys`,
    );
  }
  return {
    platform: content.platform,
    postUrl: content.postUrl,
    postId: content.postId,
    caption: content.caption,
    hashtags: [...content.hashtags],
    mentions: [...content.mentions],
    links: [...content.links],
    media: content.media.map((item, index) => ({ url: item.url, type: item.type, key: keys[index] ?? null })),
    publishedAt: content.publishedAt ? content.publishedAt.toISOString() : null,
    fetchedAt: content.fetchedAt.toISOString(),
  };
}

/**
 * The name an archived media object is stored under, inside `coverages/{campaignId}/{coverageId}/media/`.
 *
 * Deterministic on purpose: the name is the item's position and a hash of its source URL, so a retry after a
 * partial archive overwrites the object it already wrote instead of stacking a second copy of the same picture
 * beside it. The extension comes from the type the media host reported, which is the only thing that knows what
 * the bytes are.
 */
export function archivedMediaFileName(index: number, url: string, contentType: string): string {
  const digest = createHash('sha1').update(url).digest('hex').slice(0, 8);
  const ext = contentType.split('/')[1]?.replace('quicktime', 'mov').replace(/[^a-z0-9]/gi, '') || 'bin';
  return `${String(index).padStart(2, '0')}-${digest}.${ext}`;
}

/**
 * What a screen says about a coverage's archive (WORK.md items 26-31).
 *
 * The stored column has three values and the screen needs four, because NOT_ARCHIVED means two different things:
 * nobody has tried yet, and there is no provider in this deployment that can read a post on that platform at all.
 * The first is a queue position; the second is a fact about the deployment, and a brand that reads the first when
 * it is the second will wait for something that is not coming.
 *
 * NO_PROVIDER is computed here rather than stored, so it stops being true by itself on the deploy that registers a
 * provider - no backfill, no row to correct, and no column that can disagree with the registry.
 */
export type ArchiveState = 'NO_PROVIDER' | 'NOT_ARCHIVED' | 'ARCHIVED' | 'FAILED';

export function archiveStateFor(stored: string, hasProvider: boolean): ArchiveState {
  // A finished archive and a failed one are facts about this row, and a provider arriving later changes neither:
  // a failed archive is retried by the job, and an archived one is never rewritten.
  if (stored === 'ARCHIVED' || stored === 'FAILED') return stored;
  return hasProvider ? 'NOT_ARCHIVED' : 'NO_PROVIDER';
}
