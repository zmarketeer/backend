import { and, eq, inArray, lt, or, sql } from 'drizzle-orm';
import { isVisitPastGrace } from '../modules/campaigns/lateness.js';
import { NotificationsService } from '../modules/notifications/notifications.service.js';
import { PushService } from '../modules/push/push.service.js';
import { noShowRows } from '../modules/notifications/emitters.js';
import { schema, type Db } from '../db/db.js';
import { operatingDayAgo, todayInOperatingZone } from '../common/local-day.js';
import type { Platform } from '../modules/social/capabilities.js';
import type { ChainOutcome } from '../modules/social/providers/chain.js';
import type { NormalizedProfile } from '../modules/social/providers/contract.js';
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
        // number we already had would erase a fact with an absence.
        ...(profile.followers !== null ? { followers: profile.followers } : {}),
        ...(profile.avatarUrl !== null ? { avatarUrl: profile.avatarUrl } : {}),
      })
      .where(eq(schema.influencerAccounts.id, account.id));
    await db
      .insert(schema.metricSnapshots)
      .values({ accountId: account.id, day, followers: profile.followers, avgViews: profile.averageViews })
      .onConflictDoUpdate({
        target: [schema.metricSnapshots.accountId, schema.metricSnapshots.day],
        set: { followers: profile.followers, avgViews: profile.averageViews },
      });
    summary.written += 1;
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
