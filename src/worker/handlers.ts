import { and, eq, inArray, lt, or, sql } from 'drizzle-orm';
import { isVisitPastGrace } from '../modules/campaigns/lateness.js';
import { NotificationsService } from '../modules/notifications/notifications.service.js';
import { PushService } from '../modules/push/push.service.js';
import { noShowRows } from '../modules/notifications/emitters.js';
import { schema, type Db } from '../db/db.js';
import { todayInOperatingZone } from '../common/local-day.js';
import { recordAudit } from '../modules/platform/audit.service.js';
import { SettingsService } from '../modules/platform/settings.service.js';
import { chargeGiftFeeForInvitation } from '../modules/campaigns/gift-fee.service.js';

/** Copies the latest snapshot forward with a small deterministic daily drift when today's is missing. */
export async function runMetricsSnapshot(db: Db, now = new Date()) {
  // The operating zone's day, like every other calendar day in the product: the accounts and the screens are
  // read on that day, and a UTC day here writes a row that is already yesterday's for two hours every night.
  const day = todayInOperatingZone(now);
  const accounts = await db.select({ id: schema.influencerAccounts.id }).from(schema.influencerAccounts);
  let written = 0;
  for (const account of accounts) {
    const [today] = await db
      .select({ id: schema.metricSnapshots.id })
      .from(schema.metricSnapshots)
      .where(and(eq(schema.metricSnapshots.accountId, account.id), eq(schema.metricSnapshots.day, day)));
    if (today) continue;
    const [latest] = await db
      .select()
      .from(schema.metricSnapshots)
      .where(eq(schema.metricSnapshots.accountId, account.id))
      .orderBy(sql`${schema.metricSnapshots.day} desc`)
      .limit(1);
    const base = latest?.followers ?? 0;
    const drift = Math.round(base * 0.004);
    await db
      .insert(schema.metricSnapshots)
      .values({
        accountId: account.id,
        day,
        followers: base + drift,
        avgViews: latest?.avgViews ?? null,
        avgLikes: latest?.avgLikes ?? null,
        avgComments: latest?.avgComments ?? null,
      })
      .onConflictDoNothing();
    written += 1;
  }
  return { day, written };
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
  // An invitation that expired unanswered still counts as a settled participant: Ahmed's rule is that the
  // campaign's value is computed after the influencers accept, are absent, or the period ends. So the gift fee
  // row is written here too, and the unique index makes a second write impossible.
  const settings = new SettingsService(db);
  for (const row of expired) {
    await chargeGiftFeeForInvitation(db, row.id, settings, 'EXPIRED', now);
  }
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
  // A no-show is a settled participant too: she is absent, which is one of the three moments the campaign's
  // value is computed at. The fee is charged once, by constraint.
  const settings = new SettingsService(db);
  for (const row of updated) {
    await chargeGiftFeeForInvitation(db, row.id, settings, 'NO_SHOW', now);
  }
  // The brand held that slot for nothing, so it hears about it here, where the state changed.
  // The worker has no Nest container, so it builds the same pair the API gets injected.
  const notifications = new NotificationsService(db, new PushService(db));
  await notifications.emit(db, await noShowRows(db, updated.map((row) => row.id)));
  return { noShow: updated.length };
}
