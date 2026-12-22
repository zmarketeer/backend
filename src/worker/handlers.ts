import { and, eq, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { isVisitPastGrace } from '../modules/campaigns/lateness.js';
import { NotificationsService } from '../modules/notifications/notifications.service.js';
import { PushService } from '../modules/push/push.service.js';
import { coverageDeletedRows, noShowRows } from '../modules/notifications/emitters.js';
import { schema, type Db } from '../db/db.js';
import { operatingDayAgo, todayInOperatingZone } from '../common/local-day.js';
import type { Platform } from '../modules/social/capabilities.js';
import type { ChainOutcome } from '../modules/social/providers/chain.js';
import type { NormalizedCoverageMetrics, NormalizedPostContent, NormalizedProfile } from '../modules/social/providers/contract.js';
import { coverageReadDue } from '../modules/social/coverage-cadence.js';
import { archivedMediaFileName, snapshotOf } from '../modules/social/archive-snapshot.js';
import { PROFILE_SYNC_INTERVAL_DAYS } from '../modules/social/profile-cadence.js';
import { recordAudit } from '../modules/platform/audit.service.js';

/** What a profile read answers: the orchestrator's own outcome, so the worker never re-decides the chain. */
export type ProfileReader = (platform: Platform, handle: string) => Promise<ChainOutcome<NormalizedProfile>>;

/**
 * Reads the profile of every account whose last reading is older than the fifteen-day cadence (WORK.md items 18
 * and 21) and writes what the platform actually said.
 *
 * **It replaces `runMetricsSnapshot`, which invented its numbers.** That job took each account's newest snapshot
 * and wrote `followers = base + round(base * 0.004)` - a 0.4% drift it made up - with no provider call and no
 * guard. So the accounts screen's follower series and its average views grew because a job grew them. A number
 * nobody measured is worse than a gap: a gap is visible, and an invented figure is quoted in a meeting.
 *
 * What counts as the last reading is the newest `metric_snapshots` row, because that row is what a successful read
 * writes. A failed read writes nothing and leaves the last row alone, so the account stays due and the next run
 * tries again - a failure is not a reading.
 *
 * A platform with no registered provider is named in `unconfigured` rather than counted as an account that failed:
 * nothing was asked and nothing was charged, and a screen that showed it as a failure would send someone looking
 * for a broken key that does not exist yet.
 */
export async function syncProfiles(db: Db, read: ProfileReader, now = new Date()) {
  const day = todayInOperatingZone(now);
  const cutoff = operatingDayAgo(PROFILE_SYNC_INTERVAL_DAYS, now);
  const accounts = await db
    .select({
      id: schema.influencerAccounts.id,
      platform: schema.influencerAccounts.platform,
      handle: schema.influencerAccounts.handle,
      lastDay: sql<string | null>`max(${schema.metricSnapshots.day})`,
    })
    .from(schema.influencerAccounts)
    .leftJoin(schema.metricSnapshots, eq(schema.metricSnapshots.accountId, schema.influencerAccounts.id))
    .groupBy(schema.influencerAccounts.id, schema.influencerAccounts.platform, schema.influencerAccounts.handle);

  const summary = {
    day,
    due: 0,
    read: 0,
    written: 0,
    skipped: 0,
    unconfigured: [] as string[],
    failed: [] as { accountId: string; platform: string; handle: string; type: string; reason: string }[],
  };

  for (const account of accounts) {
    // A day string compares as a date because every one of them is `YYYY-MM-DD` in the same zone.
    const due = account.lastDay === null || account.lastDay <= cutoff;
    if (!due) {
      summary.skipped += 1;
      continue;
    }
    summary.due += 1;
    const outcome = await read(account.platform, account.handle);
    summary.read += 1;
    if (!outcome.ok) {
      if (outcome.refusal.type === 'UNSUPPORTED' && !outcome.attempts.length) {
        if (!summary.unconfigured.includes(account.platform)) summary.unconfigured.push(account.platform);
        continue;
      }
      summary.failed.push({
        accountId: account.id,
        platform: account.platform,
        handle: account.handle,
        type: outcome.refusal.type,
        reason: outcome.refusal.reason,
      });
      continue;
    }
    const profile = outcome.value;
    await db
      .update(schema.influencerAccounts)
      .set({
        // Only what the platform published: a null is a reading that carried no number, and writing it over a
        // number we already had would erase a fact with an absence. That rule matters most for the badge - a read
        // that does not mention verification must not turn a verified account into an unverified one (WORK.md 33).
        ...(profile.followers !== null ? { followers: profile.followers } : {}),
        ...(profile.avatarUrl !== null ? { avatarUrl: profile.avatarUrl } : {}),
        ...(profile.following !== null ? { following: profile.following } : {}),
        ...(profile.posts !== null ? { postsCount: profile.posts } : {}),
        ...(profile.bio !== null ? { accountBio: profile.bio } : {}),
        ...(profile.verified !== null ? { isVerified: profile.verified } : {}),
        ...(profile.averageViews !== null ? { averageViews: profile.averageViews } : {}),
        // The read happened, whatever it carried: this is what lets a null above be read as "the platform said
        // nothing" rather than "nobody asked".
        factsReadAt: now,
      })
      .where(eq(schema.influencerAccounts.id, account.id));
    await db
      .insert(schema.metricSnapshots)
      .values({
        accountId: account.id,
        day,
        followers: profile.followers,
        avgViews: profile.averageViews,
        following: profile.following,
        postsCount: profile.posts,
        // A row exists only because a read succeeded, and this is what says so.
        source: 'MEASURED',
      })
      .onConflictDoUpdate({
        target: [schema.metricSnapshots.accountId, schema.metricSnapshots.day],
        // The row's numbers are now a reading, so the row says so: overwriting a seeded day with a real one must not
        // leave the day labelled demo while it carries measured values.
        set: { followers: profile.followers, avgViews: profile.averageViews, source: 'MEASURED' },
      });
    summary.written += 1;
  }
  return summary;
}

/** What a coverage read answers, in the orchestrator's own shape. */
export type CoverageReader = (platform: Platform, handle: string, postUrl: string) => Promise<ChainOutcome<NormalizedCoverageMetrics>>;

/**
 * Reads the counters of every coverage whose post is due a read (WORK.md items 19 and 22) and writes them where
 * the campaign's report reads them.
 *
 * The taper is `coverage-cadence.ts`, not a number written here: a post is read every four hours for its first
 * day, daily to day seven, weekly to day thirty, and not again. Reading every post every day would pay a metered
 * provider for a number that has not moved; reading once would freeze the report at the first hour.
 *
 * **A failed read is a note, not a silence.** The row keeps `metrics_read_at` null - so it stays due and the next
 * run tries again - and `metrics_note` carries the refusal, because a post whose numbers never arrive has to say
 * why rather than look like a post nobody looked at. The counters are never written as zero for a read that did
 * not happen: zero views is a fact, and "we could not read it" is a different one.
 *
 * A coverage with no `url` has nothing to read: she has not filed the link yet, and the sweep skips it without
 * counting it as a failure.
 */
export async function syncCoverageMetrics(db: Db, read: CoverageReader, now = new Date()) {
  const rows = await db
    .select({
      id: schema.coverages.id,
      platform: schema.coverages.platform,
      url: schema.coverages.url,
      createdAt: schema.coverages.createdAt,
      metricsReadAt: schema.coverages.metricsReadAt,
      deletedDetectedAt: schema.coverages.deletedDetectedAt,
      influencerId: schema.invitations.influencerId,
      handle: schema.influencerAccounts.handle,
    })
    .from(schema.coverages)
    .innerJoin(schema.invitations, eq(schema.invitations.id, schema.coverages.invitationId))
    .leftJoin(
      schema.influencerAccounts,
      and(eq(schema.influencerAccounts.influencerId, schema.invitations.influencerId), eq(schema.influencerAccounts.platform, schema.coverages.platform)),
    );

  const summary = {
    due: 0,
    read: 0,
    written: 0,
    skipped: 0,
    withoutLink: 0,
    withoutHandle: 0,
    deleted: 0,
    failed: [] as { coverageId: string; platform: string; type: string; reason: string }[],
  };

  for (const row of rows) {
    if (!row.url) {
      summary.withoutLink += 1;
      continue;
    }
    if (!coverageReadDue({ submittedAt: row.createdAt, lastReadAt: row.metricsReadAt, deletedAt: row.deletedDetectedAt }, now)) {
      summary.skipped += 1;
      continue;
    }
    summary.due += 1;
    if (!row.handle) {
      // The counters come from the post, and the provider needs to know whose account it belongs to. Without an
      // account row there is nothing to ask about, and inventing a handle from her name would be a guess.
      summary.withoutHandle += 1;
      continue;
    }
    const outcome = await read(row.platform, row.handle, row.url);
    summary.read += 1;
    if (!outcome.ok) {
      // A 404 is the platform saying the post is gone, and that is a state change rather than a failed read: the
      // row is flagged, the taper stops (item 31), and the brand and the admin hear about it (item 32). The note is
      // still written, because a row that stops being read has to say why.
      if (outcome.refusal.type === 'GONE') {
        await db
          .update(schema.coverages)
          .set({ metricsNote: `GONE: ${outcome.refusal.reason}` })
          .where(eq(schema.coverages.id, row.id));
        if (await markCoverageDeleted(db, row.id, now)) {
          await announceCoverageDeletion(db, row.id, now);
          summary.deleted += 1;
        }
        continue;
      }
      summary.failed.push({ coverageId: row.id, platform: row.platform, type: outcome.refusal.type, reason: outcome.refusal.reason });
      await db
        .update(schema.coverages)
        .set({ metricsNote: `${outcome.refusal.type}: ${outcome.refusal.reason}` })
        .where(eq(schema.coverages.id, row.id));
      continue;
    }
    const metrics = outcome.value;
    await db
      .update(schema.coverages)
      .set({
        views: metrics.views,
        likes: metrics.likes,
        comments: metrics.comments,
        shares: metrics.shares,
        saves: metrics.saves,
        metricsReadAt: now,
        // The note is cleared: it explained why the previous read failed, and this one did not.
        metricsNote: null,
      })
      .where(eq(schema.coverages.id, row.id));
    // The day's reading, keyed by the coverage (WORK.md item 36). A later read on the same day replaces it rather
    // than adding a second row: the day's number is the last thing read about that day, and two rows would make the
    // difference between days depend on which one a reader happened to take.
    await db
      .insert(schema.coverageDailyMetrics)
      .values({
        coverageId: row.id,
        day: todayInOperatingZone(now),
        views: metrics.views,
        likes: metrics.likes,
        comments: metrics.comments,
        shares: metrics.shares,
        saves: metrics.saves,
        readAt: now,
      })
      .onConflictDoUpdate({
        target: [schema.coverageDailyMetrics.coverageId, schema.coverageDailyMetrics.day],
        set: {
          views: metrics.views,
          likes: metrics.likes,
          comments: metrics.comments,
          shares: metrics.shares,
          saves: metrics.saves,
          readAt: now,
        },
      });
    summary.written += 1;
  }
  return summary;
}

/** What the archive asks a provider for: the post's own words rather than its numbers (WORK.md item 27). */
export type PostContentReader = (
  platform: Platform,
  handle: string,
  postUrl: string,
) => Promise<ChainOutcome<NormalizedPostContent>>;

/** The bytes of one media item, or why they could not be read. */
export type MediaFetcher = (url: string) => Promise<{ bytes: Buffer; contentType: string } | { error: string }>;

/** Where an archived media object goes, and the key it landed on. */
export type ArchivedMediaWriter = (input: {
  campaignId: string;
  coverageId: string;
  fileName: string;
  contentType: string;
  bytes: Buffer;
}) => Promise<{ key: string }>;

/**
 * How long a failed archive waits before it is tried again.
 *
 * The queue runs hourly, and a FAILED row retried on every run would be twenty-four metered calls a day for a post
 * that may never answer. Six hours clears an outage the same day while keeping a permanent failure cheap.
 */
export const ARCHIVE_RETRY_MS = 6 * 60 * 60 * 1000;

/** How many media files one post's archive will keep. A carousel is ten; a hundred is a scrape gone wrong. */
export const ARCHIVE_MEDIA_CEILING = 20;

/**
 * Record that the platform confirmed this post is gone (WORK.md item 31).
 *
 * Conditional on the flag still being false, so the two jobs that can discover a deletion - the archive and the
 * counters read - cannot both announce it: the one whose update matched a row is the one that tells people, and the
 * other learns nothing happened. The snapshot and the media are deliberately untouched. Keeping them is the whole
 * reason the archive exists.
 */
export async function markCoverageDeleted(db: Db, coverageId: string, now = new Date()): Promise<boolean> {
  const updated = await db
    .update(schema.coverages)
    .set({ isDeletedOnPlatform: true, deletedDetectedAt: now })
    .where(and(eq(schema.coverages.id, coverageId), eq(schema.coverages.isDeletedOnPlatform, false)))
    .returning({ id: schema.coverages.id });
  return updated.length > 0;
}

/**
 * Tell the brand's people and the admins that a post they are reporting on is gone, and record that the platform
 * said so.
 *
 * The words say the post is no longer on the platform, not who removed it: a 404 is the platform saying the thing
 * does not exist, and whether she deleted it, the account was removed or the platform took it down is something no
 * provider in this build can tell us. The event is named after the case the specification cares about, and the
 * sentence stops where the evidence stops.
 */
async function announceCoverageDeletion(db: Db, coverageId: string, now: Date): Promise<void> {
  const [ctx] = await db
    .select({
      campaignId: schema.invitations.campaignId,
      organizationId: schema.brands.organizationId,
    })
    .from(schema.coverages)
    .innerJoin(schema.invitations, eq(schema.invitations.id, schema.coverages.invitationId))
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
    .innerJoin(schema.brands, eq(schema.brands.id, schema.campaigns.brandId))
    .where(eq(schema.coverages.id, coverageId));
  // The worker has no Nest container, so it builds the same pair the API gets injected.
  const notifications = new NotificationsService(db, new PushService(db));
  await notifications.emit(db, await coverageDeletedRows(db, coverageId));
  await recordAudit(db, {
    scope: 'BRAND',
    organizationId: ctx?.organizationId ?? null,
    actorUserId: null,
    actorKind: 'SYSTEM',
    action: 'COVERAGE_DELETED_ON_PLATFORM',
    subjectKind: 'COVERAGE',
    subjectId: coverageId,
    from: { isDeletedOnPlatform: false },
    to: { isDeletedOnPlatform: true, detectedAt: now },
    metadata: { campaignId: ctx?.campaignId ?? null },
  });
}

/**
 * Copies a coverage's post before the platform can take it away (WORK.md items 26, 28, 29, 31).
 *
 * The job is separate from the counters read on purpose (item 24): the numbers are what a campaign is judged on and
 * the archive is evidence, so a media host that is down, a provider that cannot read captions, or a video larger
 * than the ceiling must not stop a single number from being written. This job writes `media_archive_status` and
 * nothing else - it never touches `views`, `likes`, `comments`, `metrics_read_at` or `metrics_note`.
 *
 * **The snapshot is write-once (item 28).** The update that stores it is conditional on `archived_at` still being
 * null, so a second run - or two replicas racing - cannot rewrite a copy that was already taken. A retry after a
 * media failure fills in the media and flips the status to ARCHIVED without going near the snapshot.
 *
 * **Three states, and a retry that is its own clock (item 29).** NOT_ARCHIVED is "nobody has tried"; FAILED is "it
 * was tried and it did not work", with the reason in `archive_note` and the attempt time in `archive_attempted_at`
 * so the next try is paced by that rather than by every sweep. A FAILED row is retried; an ARCHIVED row never is.
 *
 * **A 404 is a deletion, and only a 404 is (item 30).** GONE flags the row, keeps what was already archived and
 * stops the taper. A 429 or a 5xx is a failed attempt and leaves the row as it was, waiting for its next try.
 */
export async function archiveCoverageMedia(
  db: Db,
  deps: { read: PostContentReader; fetchMedia: MediaFetcher; writeMedia: ArchivedMediaWriter },
  now = new Date(),
) {
  const rows = await db
    .select({
      id: schema.coverages.id,
      platform: schema.coverages.platform,
      url: schema.coverages.url,
      campaignId: schema.invitations.campaignId,
      mediaArchiveStatus: schema.coverages.mediaArchiveStatus,
      archivedAt: schema.coverages.archivedAt,
      archiveAttemptedAt: schema.coverages.archiveAttemptedAt,
      isDeletedOnPlatform: schema.coverages.isDeletedOnPlatform,
      handle: schema.influencerAccounts.handle,
    })
    .from(schema.coverages)
    .innerJoin(schema.invitations, eq(schema.invitations.id, schema.coverages.invitationId))
    .leftJoin(
      schema.influencerAccounts,
      and(
        eq(schema.influencerAccounts.influencerId, schema.invitations.influencerId),
        eq(schema.influencerAccounts.platform, schema.coverages.platform),
      ),
    )
    .where(isNotNull(schema.coverages.url));

  const summary = {
    due: 0,
    read: 0,
    archived: 0,
    mediaStored: 0,
    skipped: 0,
    withoutHandle: 0,
    waitingRetry: 0,
    deleted: [] as string[],
    unconfigured: [] as string[],
    failed: [] as { coverageId: string; platform: string; type: string; reason: string }[],
  };

  for (const row of rows) {
    if (row.isDeletedOnPlatform) {
      // Already known gone: nothing to fetch, and the archive that exists stays exactly as it is.
      summary.skipped += 1;
      continue;
    }
    if (row.mediaArchiveStatus === 'ARCHIVED') {
      summary.skipped += 1;
      continue;
    }
    if (
      row.mediaArchiveStatus === 'FAILED' &&
      row.archiveAttemptedAt !== null &&
      now.getTime() - row.archiveAttemptedAt.getTime() < ARCHIVE_RETRY_MS
    ) {
      summary.waitingRetry += 1;
      continue;
    }
    if (!row.handle) {
      // Same rule as the counters: the provider needs to know whose account the post is on, and a handle invented
      // from her name would be a guess filed against a real account.
      summary.withoutHandle += 1;
      continue;
    }

    summary.due += 1;
    const outcome = await deps.read(row.platform, row.handle, row.url!);
    summary.read += 1;

    if (!outcome.ok) {
      if (outcome.refusal.type === 'GONE') {
        if (await markCoverageDeleted(db, row.id, now)) {
          await announceCoverageDeletion(db, row.id, now);
          summary.deleted.push(row.id);
        }
        continue;
      }
      if (outcome.refusal.type === 'UNSUPPORTED' && !outcome.attempts.length) {
        // No provider serves post content in this deployment. Nothing was asked and nothing was charged, so the row
        // is left NOT_ARCHIVED - the same shape the profile sweep uses for a platform with no provider - rather
        // than being marked failed for a route that does not exist yet.
        if (!summary.unconfigured.includes(row.platform)) summary.unconfigured.push(row.platform);
        continue;
      }
      summary.failed.push({ coverageId: row.id, platform: row.platform, type: outcome.refusal.type, reason: outcome.refusal.reason });
      await db
        .update(schema.coverages)
        .set({
          mediaArchiveStatus: 'FAILED',
          archiveAttemptedAt: now,
          archiveNote: `${outcome.refusal.type}: ${outcome.refusal.reason}`,
        })
        .where(eq(schema.coverages.id, row.id));
      continue;
    }

    const content = outcome.value;
    const media = content.media.slice(0, ARCHIVE_MEDIA_CEILING);
    const keys: (string | null)[] = [];
    const mediaErrors: string[] = [];
    for (const [index, item] of media.entries()) {
      const fetched = await deps.fetchMedia(item.url);
      if ('error' in fetched) {
        keys.push(null);
        mediaErrors.push(`${item.url}: ${fetched.error}`);
        continue;
      }
      try {
        const written = await deps.writeMedia({
          campaignId: row.campaignId,
          coverageId: row.id,
          fileName: archivedMediaFileName(index, item.url, fetched.contentType),
          contentType: fetched.contentType,
          bytes: fetched.bytes,
        });
        keys.push(written.key);
        summary.mediaStored += 1;
      } catch (error) {
        keys.push(null);
        mediaErrors.push(`${item.url}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    const complete = mediaErrors.length === 0;
    const status = complete ? 'ARCHIVED' : 'FAILED';
    const note = complete
      ? null
      : `MEDIA_INCOMPLETE: ${mediaErrors.length} of ${media.length} file(s) not stored - ${mediaErrors[0]}`;
    const snapshot = snapshotOf({ ...content, media }, keys);

    if (row.archivedAt === null) {
      // The copy is taken once. The `is null` in the where clause is the guarantee, not the read above it: two
      // replicas can both see null, and only one of these updates may write the snapshot.
      await db
        .update(schema.coverages)
        .set({
          archivedSnapshot: snapshot as never,
          archivedAt: now,
          platformPostId: content.postId,
          mediaArchiveStatus: status,
          archiveAttemptedAt: now,
          archiveNote: note,
        })
        .where(and(eq(schema.coverages.id, row.id), isNull(schema.coverages.archivedAt)));
    } else {
      // The snapshot is already taken and is never rewritten; only the media retry's outcome changes here.
      await db
        .update(schema.coverages)
        .set({ mediaArchiveStatus: status, archiveAttemptedAt: now, archiveNote: note })
        .where(eq(schema.coverages.id, row.id));
    }
    if (complete) summary.archived += 1;
    else summary.failed.push({ coverageId: row.id, platform: row.platform, type: 'MEDIA_INCOMPLETE', reason: note! });
  }
  return summary;
}

/**
 * Expires invitations nobody answered before their deadline.
 *
 * The worker is the only writer on this path and no person asked for it, so each row is recorded as
 * SYSTEM with the deadline it passed. Without it an invitation that simply disappeared from a brand's
 * list had no explanation anywhere: the state moved and nothing said why.
 */
export async function expireInvitations(db: Db, now = new Date()) {
  // Two clocks expire an invitation, and either is enough: the invitation's own expiry, and the campaign's
  // last day for accepting one. The campaign deadline is read here rather than copied onto every invitation
  // when it is created, so a brand that moves its deadline moves every pending invitation with it instead of
  // leaving rows carrying a date the campaign no longer means.
  // The campaign deadline is a calendar day in the operating zone, so today is read in that zone. Read in UTC it
  // sat a day behind between midnight and two in the morning, and a campaign that stopped taking answers
  // yesterday kept its pending invitations alive for those two hours.
  // Compare against the same source that produced the value: a calendar day beside a calendar day.
  const today = todayInOperatingZone(now);
  const expired = await db
    .update(schema.invitations)
    .set({ status: 'EXPIRED', updatedAt: now })
    .where(
      and(
        eq(schema.invitations.status, 'PENDING'),
        or(
          lt(schema.invitations.expiresAt, now),
          sql`exists (
            select 1 from ${schema.campaigns}
            where ${schema.campaigns.id} = ${schema.invitations.campaignId}
              and ${schema.campaigns.invitationDeadline} is not null
              and ${schema.campaigns.invitationDeadline} < ${today}::date
          )`,
        ),
      ),
    )
    .returning({
      id: schema.invitations.id,
      campaignId: schema.invitations.campaignId,
      influencerId: schema.invitations.influencerId,
      offerNet: schema.invitations.offerNet,
      proposedNet: schema.invitations.proposedNet,
      expiresAt: schema.invitations.expiresAt,
    });
  for (const row of expired) {
    const [campaign] = await db
      .select({ brandId: schema.campaigns.brandId, currency: schema.campaigns.currency })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, row.campaignId));
    if (!campaign) continue;
    const [brand] = await db
      .select({ organizationId: schema.brands.organizationId })
      .from(schema.brands)
      .where(eq(schema.brands.id, campaign.brandId));
    await recordAudit(db, {
      scope: 'BRAND',
      organizationId: brand?.organizationId ?? null,
      actorUserId: null,
      actorKind: 'SYSTEM',
      action: 'INVITATION_EXPIRED',
      subjectKind: 'INVITATION',
      subjectId: row.id,
      from: { status: 'PENDING' },
      to: { status: 'EXPIRED', expiredAt: now },
      // Who and for how much, as every invitation event carries them: an expiry that says only "PENDING
      // became EXPIRED" leaves a brand unable to tell which offer went unanswered.
      metadata: {
        campaignId: row.campaignId,
        influencerId: row.influencerId,
        amount: row.proposedNet ?? row.offerNet ?? null,
        currency: campaign.currency,
        expiresAt: row.expiresAt,
      },
    });
  }
  return { expired: expired.length };
}

/**
 * Booked visits that never happened. A booking whose day has ended in the branch's own country,
 * with nobody checked in, becomes NO_SHOW: the slot goes back to the branch and the brand sees
 * what happened instead of a booking that quietly never occurred. A row that was checked in is
 * never touched, however old, because that visit did happen.
 */
export async function sweepNoShows(db: Db, now = new Date(), graceHours = 0) {
  const candidates = await db
    .select({
      id: schema.invitations.id,
      visitAt: schema.invitations.visitAt,
      countryCode: schema.branches.countryCode,
    })
    .from(schema.invitations)
    .leftJoin(schema.branches, eq(schema.branches.id, schema.invitations.branchId))
    .where(and(eq(schema.invitations.executionStatus, 'BOOKED'), lt(schema.invitations.visitAt, now)));
  const missed: string[] = [];
  for (const row of candidates) {
    if (!row.visitAt) continue;
    // The day is the branch's, not the server's: a visit at 20:00 in Cairo is still ahead at 21:00
    // in a server running on UTC, and marking it missed would take a slot the branch still holds.
    if (isVisitPastGrace(row.visitAt, row.countryCode, graceHours, now)) missed.push(row.id);
  }
  if (!missed.length) return { noShow: 0 };
  const updated = await db
    .update(schema.invitations)
    .set({ executionStatus: 'NO_SHOW', updatedAt: now })
    .where(inArray(schema.invitations.id, missed))
    .returning({ id: schema.invitations.id });
  // The brand held that slot for nothing, so it hears about it here, where the state changed.
  // The worker has no Nest container, so it builds the same pair the API gets injected.
  const notifications = new NotificationsService(db, new PushService(db));
  await notifications.emit(db, await noShowRows(db, updated.map((row) => row.id)));
  return { noShow: updated.length };
}
