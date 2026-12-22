import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { CoveragesService } from '../src/modules/coverages/coverages.service.js';
import { archiveStateFor } from '../src/modules/social/archive-snapshot.js';
import { schema } from '../src/db/db.js';
import { archiveCoverageMedia, ARCHIVE_RETRY_MS, markCoverageDeleted } from '../src/worker/handlers.js';
import { coverageReadDue, nextCoverageReadAt } from '../src/modules/social/coverage-cadence.js';
import type { NormalizedPostContent } from '../src/modules/social/providers/contract.js';
import type { ChainOutcome } from '../src/modules/social/providers/chain.js';

/**
 * WORK.md items 26-32: the archive, against a fake provider that answers a post and then a 404.
 *
 * The cases that matter are the ones a real provider will exercise on its first day: a post that answers, a post
 * that is gone, a media host that fails one file, and a retry that must not rewrite the copy already taken. The
 * numbers are checked in every one of them, because item 24 is a promise that the archive cannot break.
 */
// The object store is switched off and a directory stands in for it, the same way the coverage media spec does it:
// a signed link to a bucket that does not exist proves nothing about whether the read works.
const mediaRoot = await mkdtemp(join(tmpdir(), 'archive-read-'));
delete process.env.S3_ENDPOINT;
delete process.env.S3_BUCKET;
delete process.env.S3_ACCESS_KEY;
delete process.env.S3_SECRET_KEY;
delete process.env.S3_PUBLIC_BASE_URL;
process.env.STORAGE_LOCAL_DIR = mediaRoot;

let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;
let invitationId: string;
let campaignId: string;

const HOUR = 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 6);
  const [campaign] = await ctx.db
    .update(schema.campaigns)
    .set({ status: 'ACTIVE' })
    .where(eq(schema.campaigns.brandId, seed.brandId))
    .returning();
  campaignId = campaign.id;
  const [existing] = await ctx.db
    .select()
    .from(schema.invitations)
    .where(
      and(
        eq(schema.invitations.campaignId, campaign.id),
        eq(schema.invitations.influencerId, seed.influencerProfileId),
      ),
    );
  invitationId =
    existing?.id ??
    (
      await ctx.db
        .insert(schema.invitations)
        .values({ campaignId: campaign.id, influencerId: seed.influencerProfileId, status: 'COMPLETED', offerNet: 5000 })
        .returning()
    )[0].id;
  const [account] = await ctx.db
    .select({ id: schema.influencerAccounts.id })
    .from(schema.influencerAccounts)
    .where(
      and(
        eq(schema.influencerAccounts.influencerId, seed.influencerProfileId),
        eq(schema.influencerAccounts.platform, 'INSTAGRAM'),
      ),
    );
  if (!account) {
    await ctx.db
      .insert(schema.influencerAccounts)
      .values({ influencerId: seed.influencerProfileId, platform: 'INSTAGRAM', handle: 'archive-fixture', followers: 1000 });
  }
}, 240_000);

afterAll(async () => {
  await ctx.close();
});

let seq = 0;
async function coverage(input: { url?: string | null; status?: 'PENDING' | 'APPROVED'; views?: number }) {
  const [row] = await ctx.db
    .insert(schema.coverages)
    .values({
      invitationId,
      platform: 'INSTAGRAM',
      format: 'POST',
      deliverableKey: `IG:POST:archive-${seq++}`,
      url: input.url === undefined ? `https://www.instagram.com/p/archive-${seq}/` : input.url,
      status: input.status ?? 'APPROVED',
      views: input.views ?? null,
      createdAt: ago(HOUR),
    })
    .returning();
  return row;
}

const content = (postUrl: string, overrides: Partial<NormalizedPostContent> = {}): NormalizedPostContent => ({
  platform: 'INSTAGRAM',
  postUrl,
  postId: 'ig-post-1',
  caption: 'قهوة الصبح',
  hashtags: ['#coffee'],
  mentions: ['@glowlab'],
  links: ['https://example.test/menu'],
  media: [
    { url: 'https://cdn.test/1.jpg', type: 'IMAGE' },
    { url: 'https://cdn.test/2.jpg', type: 'IMAGE' },
  ],
  publishedAt: new Date('2026-12-20T09:00:00Z'),
  fetchedAt: new Date('2026-12-22T09:00:00Z'),
  ...overrides,
});

const answers =
  (post: NormalizedPostContent) =>
  async (_platform: string, _handle: string, postUrl: string): Promise<ChainOutcome<NormalizedPostContent>> => ({
    ok: true,
    servedBy: 'fake',
    attempts: [],
    value: { ...post, postUrl },
  });

const gone = async (platform: string): Promise<ChainOutcome<NormalizedPostContent>> => ({
  ok: false,
  attempts: [{ strategy: 'fake', platform, refusal: { type: 'GONE', reason: 'the platform answered 404' } }],
  refusal: { type: 'GONE', reason: 'the platform answered 404' },
});

const bytes = async () => ({ bytes: Buffer.from('jpegbytes'), contentType: 'image/jpeg' });
const writeTo = (keys: string[]) => async (input: { coverageId: string; fileName: string }) => {
  const key = `coverages/${campaignId}/${input.coverageId}/media/${input.fileName}`;
  keys.push(key);
  return { key };
};

describe('the media archive', () => {
  it('copies the post and its media, and never touches the numbers', async () => {
    const row = await coverage({ views: 77 });
    const keys: string[] = [];
    const summary = await archiveCoverageMedia(ctx.db, {
      read: answers(content('')),
      fetchMedia: bytes,
      writeMedia: writeTo(keys),
    });

    expect(summary.archived).toBeGreaterThan(0);
    const [after] = await ctx.db.select().from(schema.coverages).where(eq(schema.coverages.id, row.id));
    const snapshot = after.archivedSnapshot as any;
    expect(snapshot.caption).toBe('قهوة الصبح');
    expect(snapshot.hashtags).toEqual(['#coffee']);
    expect(snapshot.media).toHaveLength(2);
    expect(snapshot.media[0].key).toContain(`coverages/${campaignId}/${row.id}/media/`);
    expect(after.archivedAt).not.toBeNull();
    expect(after.mediaArchiveStatus).toBe('ARCHIVED');
    expect(after.platformPostId).toBe('ig-post-1');
    expect(after.archiveNote).toBeNull();
    // Item 24: the numbers are the other job's, and the archive may not touch them.
    expect(after.views).toBe(77);
    expect(after.metricsReadAt).toBeNull();
    expect(after.metricsNote).toBeNull();
  });

  it('does not rewrite a snapshot it already took', async () => {
    const row = await coverage({});
    const first = await archiveCoverageMedia(ctx.db, {
      read: answers(content('')),
      fetchMedia: bytes,
      writeMedia: writeTo([]),
    });
    expect(first.archived).toBeGreaterThan(0);
    const [afterFirst] = await ctx.db.select().from(schema.coverages).where(eq(schema.coverages.id, row.id));

    // Put the row back into the state a partial media failure leaves: the copy exists, the status says it is not
    // finished. The next run reads the post again and finds a different caption - a post edited after the fact.
    await ctx.db
      .update(schema.coverages)
      .set({ mediaArchiveStatus: 'FAILED', archiveAttemptedAt: null })
      .where(eq(schema.coverages.id, row.id));
    await archiveCoverageMedia(ctx.db, {
      read: answers(content('', { caption: 'نص مختلف تماماً' })),
      fetchMedia: bytes,
      writeMedia: writeTo([]),
    });

    const [afterSecond] = await ctx.db.select().from(schema.coverages).where(eq(schema.coverages.id, row.id));
    expect((afterSecond.archivedSnapshot as any).caption).toBe('قهوة الصبح');
    expect(afterSecond.archivedAt?.toISOString()).toBe(afterFirst.archivedAt?.toISOString());
    expect(afterSecond.mediaArchiveStatus).toBe('ARCHIVED');
  });

  it('keeps the copy, flags the deletion and stops the schedule when the post is gone', async () => {
    const row = await coverage({ views: 12 });
    await archiveCoverageMedia(ctx.db, { read: answers(content('')), fetchMedia: bytes, writeMedia: writeTo([]) });
    const before = await ctx.db.select().from(schema.coverages).where(eq(schema.coverages.id, row.id));

    // The post is deleted, so the archive run after it must not be the one that loses the evidence.
    await ctx.db
      .update(schema.coverages)
      .set({ mediaArchiveStatus: 'FAILED', archiveAttemptedAt: null })
      .where(eq(schema.coverages.id, row.id));
    const summary = await archiveCoverageMedia(ctx.db, { read: gone, fetchMedia: bytes, writeMedia: writeTo([]) });
    expect(summary.deleted).toContain(row.id);

    const [after] = await ctx.db.select().from(schema.coverages).where(eq(schema.coverages.id, row.id));
    expect(after.isDeletedOnPlatform).toBe(true);
    expect(after.deletedDetectedAt).not.toBeNull();
    // The snapshot and the media key survive the deletion: that is what the archive is for.
    expect((after.archivedSnapshot as any).caption).toBe((before[0].archivedSnapshot as any).caption);
    expect((after.archivedSnapshot as any).media[0].key).not.toBeNull();
    expect(after.views).toBe(12);

    // Item 32: the brand's people and the admins were told, and the trail says the platform said so.
    const notes = await ctx.db
      .select({ userId: schema.notifications.userId, title: schema.notifications.title })
      .from(schema.notifications)
      .where(eq(schema.notifications.subjectId, row.id));
    expect(notes.length).toBeGreaterThan(0);
    expect(notes[0].title).toContain('المنصة');

    // Item 31: the taper stops, and a second run does not ask the platform again.
    const asked: string[] = [];
    await archiveCoverageMedia(ctx.db, {
      read: async (platform, handle, postUrl) => {
        asked.push(postUrl);
        return gone(platform);
      },
      fetchMedia: bytes,
      writeMedia: writeTo([]),
    });
    expect(asked).not.toContain(after.url);
  });

  it('marks a failed archive without touching the numbers, and waits before retrying', async () => {
    const row = await coverage({ views: 40 });
    const summary = await archiveCoverageMedia(ctx.db, {
      read: async (platform) => ({
        ok: false,
        attempts: [{ strategy: 'fake', platform, refusal: { type: 'TRANSIENT', reason: 'upstream 503' } }],
        refusal: { type: 'TRANSIENT', reason: 'upstream 503' },
      }),
      fetchMedia: bytes,
      writeMedia: writeTo([]),
    });
    expect(summary.failed.length).toBeGreaterThan(0);

    const [after] = await ctx.db.select().from(schema.coverages).where(eq(schema.coverages.id, row.id));
    expect(after.mediaArchiveStatus).toBe('FAILED');
    expect(after.archiveNote).toContain('503');
    expect(after.archivedSnapshot).toBeNull();
    expect(after.isDeletedOnPlatform).toBe(false);
    // A 503 is not a deletion, and it is not a reading either.
    expect(after.views).toBe(40);
    expect(after.metricsNote).toBeNull();

    // Inside the retry floor the row is left alone: a permanent failure must not cost a call every hour.
    const again = await archiveCoverageMedia(ctx.db, {
      read: async () => {
        throw new Error('a failed archive was retried before its floor');
      },
      fetchMedia: bytes,
      writeMedia: writeTo([]),
    });
    expect(again.waitingRetry).toBeGreaterThan(0);

    // Past the floor it is tried again, and this time it works.
    await ctx.db
      .update(schema.coverages)
      .set({ archiveAttemptedAt: ago(ARCHIVE_RETRY_MS + HOUR) })
      .where(eq(schema.coverages.id, row.id));
    await archiveCoverageMedia(ctx.db, { read: answers(content('')), fetchMedia: bytes, writeMedia: writeTo([]) });
    const [retried] = await ctx.db.select().from(schema.coverages).where(eq(schema.coverages.id, row.id));
    expect(retried.mediaArchiveStatus).toBe('ARCHIVED');
    expect(retried.archiveNote).toBeNull();
  });

  it('keeps the snapshot and names the file when one media item cannot be stored', async () => {
    const row = await coverage({});
    await archiveCoverageMedia(ctx.db, {
      read: answers(content('')),
      fetchMedia: async (url) =>
        url.endsWith('2.jpg') ? { error: 'the media host answered 403' } : { bytes: Buffer.from('x'), contentType: 'image/jpeg' },
      writeMedia: writeTo([]),
    });
    const [after] = await ctx.db.select().from(schema.coverages).where(eq(schema.coverages.id, row.id));
    // The words are kept even though one picture is not: the caption is what dies with the post.
    expect(after.archivedAt).not.toBeNull();
    expect(after.mediaArchiveStatus).toBe('FAILED');
    expect(after.archiveNote).toContain('MEDIA_INCOMPLETE');
    expect(after.archiveNote).toContain('403');
    const snapshot = after.archivedSnapshot as any;
    expect(snapshot.media[0].key).not.toBeNull();
    expect(snapshot.media[1].key).toBeNull();
  });

  it('leaves a platform with no provider unconfigured rather than failed', async () => {
    const row = await coverage({});
    const summary = await archiveCoverageMedia(ctx.db, {
      read: async (platform) => ({
        ok: false,
        attempts: [],
        refusal: { type: 'UNSUPPORTED', reason: `No provider serves POST_CONTENT for ${platform} in this deployment` },
      }),
      fetchMedia: bytes,
      writeMedia: writeTo([]),
    });
    expect(summary.unconfigured.length).toBeGreaterThan(0);
    const [after] = await ctx.db.select().from(schema.coverages).where(eq(schema.coverages.id, row.id));
    expect(after.mediaArchiveStatus).toBe('NOT_ARCHIVED');
    expect(after.archiveNote).toBeNull();
  });
});

describe('a deletion outranks the taper', () => {
  it('stops a due post and reports no next reading', () => {
    const submittedAt = ago(2 * HOUR);
    const state = { submittedAt, lastReadAt: null };
    expect(coverageReadDue(state, new Date())).toBe(true);
    const deleted = { ...state, deletedAt: ago(HOUR) };
    expect(coverageReadDue(deleted, new Date())).toBe(false);
    expect(nextCoverageReadAt(deleted, new Date())).toBeNull();
  });

  it('flips the flag once, so two jobs cannot both announce the same deletion', async () => {
    const row = await coverage({});
    expect(await markCoverageDeleted(ctx.db, row.id)).toBe(true);
    expect(await markCoverageDeleted(ctx.db, row.id)).toBe(false);
  });
});

describe('the archive as a screen reads it', () => {
  it('returns the snapshot and a signed link per stored file, and only to the brand that owns it', async () => {
    const row = await coverage({});
    await archiveCoverageMedia(ctx.db, { read: answers(content('')), fetchMedia: bytes, writeMedia: writeTo([]) });

    const coverages = ctx.app.get(CoveragesService);
    const read = await coverages.archiveOf(row.id);
    expect(read.status).toBe('ARCHIVED');
    expect((read.snapshot as any).caption).toBe('قهوة الصبح');
    expect(read.media).toHaveLength(2);
    // A signed, expiring link - never a public path, and one per file we kept.
    expect(read.media[0].url).toBeTruthy();
    expect(read.media[0].key).toContain(`/media/`);
    expect(read.deleted).toBe(false);

    // The brand on the campaign reads it; a brand that is not on the campaign does not, and the key in the read is
    // not a permission on its own.
    await expect(coverages.archiveForBrand({ brandId: seed.brandId } as any, row.id)).resolves.toMatchObject({
      coverageId: row.id,
    });
    await expect(
      coverages.archiveForBrand({ brandId: '00000000-0000-4000-8000-000000000000' } as any, row.id),
    ).rejects.toThrow();
  });

  it('says a deleted post is deleted while the copy stays readable', async () => {
    const row = await coverage({});
    await archiveCoverageMedia(ctx.db, { read: answers(content('')), fetchMedia: bytes, writeMedia: writeTo([]) });
    await ctx.db
      .update(schema.coverages)
      .set({ mediaArchiveStatus: 'FAILED', archiveAttemptedAt: null })
      .where(eq(schema.coverages.id, row.id));
    await archiveCoverageMedia(ctx.db, { read: gone, fetchMedia: bytes, writeMedia: writeTo([]) });

    const read = await ctx.app.get(CoveragesService).archiveOf(row.id);
    expect(read.deleted).toBe(true);
    expect(read.deletedAt).not.toBeNull();
    // The copy survives the deletion, and the screen can still draw it.
    expect((read.snapshot as any).caption).toBe('قهوة الصبح');
    expect(read.media).toHaveLength(2);
  });
});

describe('the archive state a screen reads', () => {
  it('names a platform with no provider instead of pretending a copy is on its way', () => {
    // Four states from three columns: NOT_ARCHIVED means "nobody has tried" only when somebody could.
    expect(archiveStateFor('NOT_ARCHIVED', false)).toBe('NO_PROVIDER');
    expect(archiveStateFor('NOT_ARCHIVED', true)).toBe('NOT_ARCHIVED');
    // A finished or failed archive is a fact about the row, and a provider arriving later changes neither.
    expect(archiveStateFor('ARCHIVED', false)).toBe('ARCHIVED');
    expect(archiveStateFor('FAILED', false)).toBe('FAILED');
  });

  it('reports NO_PROVIDER on the read while this build has no provider for the platform', async () => {
    const row = await coverage({});
    const read = await ctx.app.get(CoveragesService).archiveOf(row.id);
    // Nothing is registered for POST_CONTENT in this deployment, so the honest answer is that archiving is not
    // switched on for this platform - not that a copy is pending.
    expect(read.status).toBe('NOT_ARCHIVED');
    expect(read.state).toBe('NO_PROVIDER');
  });
});
