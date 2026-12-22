/**
 * Corrects stored invitation expiry dates to the rule, and only ever gives time.
 *
 * The bug (#440) capped an invitation's `expiresAt` at the campaign's start day, so a live row can carry a date
 * earlier than the deadline the brand set. Correcting it is a write on a live campaign, so the rule for that
 * write is asymmetric and stated here rather than left to the operator:
 *
 *   a correction may give time, never take it.
 *
 * A row is extended only when the rule produces a LATER instant than what is stored. Where the rule would
 * produce an earlier one, the stored value stands: an invitation already in someone's hands must not expire
 * sooner because we fixed a calculation.
 *
 * Dry run by default. Every row it changes is named with its old and new value in the output and in an audit
 * event, so the change can be read back and undone.
 *
 *   pnpm tsx scripts/extend-invitation-expiry.ts            # print what would change
 *   pnpm tsx scripts/extend-invitation-expiry.ts --apply    # write it
 */
import { and, eq, isNull, or } from 'drizzle-orm';
import { db, schema } from '../src/db/db.js';
import { invitationExpiresAt } from '../src/modules/campaigns/invitation-window.js';
import { recordAudit } from '../src/modules/platform/audit.service.js';

const apply = process.argv.includes('--apply');

async function main() {
  const pending = await db
    .select({
      id: schema.invitations.id,
      campaignId: schema.invitations.campaignId,
      influencerId: schema.invitations.influencerId,
      expiresAt: schema.invitations.expiresAt,
      deadline: schema.campaigns.invitationDeadline,
      startsOn: schema.campaigns.startsOn,
      brandId: schema.campaigns.brandId,
    })
    .from(schema.invitations)
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
    .where(eq(schema.invitations.status, 'PENDING'));

  const changes: { id: string; campaignId: string; from: string | null; to: string; reason: string }[] = [];
  const skipped: { id: string; stored: string | null; rule: string }[] = [];

  for (const row of pending) {
    const [branch] = await db
      .select({ countryCode: schema.branches.countryCode })
      .from(schema.branches)
      .where(eq(schema.branches.brandId, row.brandId))
      .limit(1);
    const ruleDate = invitationExpiresAt({
      now: new Date(),
      defaultValidityHours: 0, // irrelevant while the campaign has a deadline; a campaign without one is skipped below
      invitationDeadline: row.deadline ?? null,
      countryCode: branch?.countryCode,
    });
    if (!row.deadline) {
      skipped.push({ id: row.id, stored: row.expiresAt?.toISOString() ?? null, rule: ruleDate.toISOString() });
      continue;
    }
    const stored = row.expiresAt?.getTime() ?? null;
    // The asymmetry: extend, never shorten.
    if (stored !== null && ruleDate.getTime() <= stored) {
      skipped.push({ id: row.id, stored: row.expiresAt?.toISOString() ?? null, rule: ruleDate.toISOString() });
      continue;
    }
    changes.push({
      id: row.id,
      campaignId: row.campaignId,
      from: row.expiresAt?.toISOString() ?? null,
      to: ruleDate.toISOString(),
      reason: 'expiry follows the campaign deadline the brand set, not the campaign start day',
    });
  }

  console.log(JSON.stringify({ apply, changed: changes.length, unchanged: skipped.length, changes, skipped }, null, 2));

  if (!apply) {
    console.log('dry run: nothing written. Pass --apply to write the changes above.');
    return;
  }

  for (const change of changes) {
    await db.transaction(async (tx) => {
      await tx
        .update(schema.invitations)
        .set({ expiresAt: new Date(change.to), updatedAt: new Date() })
        .where(and(eq(schema.invitations.id, change.id), or(isNull(schema.invitations.expiresAt), eq(schema.invitations.status, 'PENDING'))));
      await recordAudit(tx as never, {
        scope: 'PLATFORM',
        action: 'INVITATION_EXPIRY_EXTENDED',
        subjectKind: 'INVITATION',
        subjectId: change.id,
        from: { expiresAt: change.from },
        to: { expiresAt: change.to },
        metadata: { campaignId: change.campaignId, reason: change.reason },
      });
    });
  }
  console.log(`extended ${changes.length} invitation(s); ${skipped.length} left as they are.`);
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
