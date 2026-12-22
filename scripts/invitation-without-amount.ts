/**
 * Counts the invitations that are open on a cash campaign and carry no amount - read only, no write at all.
 *
 * `#543` closed the door: since `57a0905` a direct invite is priced from her own posted rate, and the fix in
 * #544 refuses an acceptance when the campaign offers cash and the agreement is worth nothing. Neither of
 * them touches the rows already stored. An invitation written before that rule still sits in the table with
 * `offer_net` null, still draws «قبول العرض», and until #544 deployed it could still be accepted into an
 * agreement that owes her nothing. يارا إبراهيم's `ae5cdab6` on campaign `b785e9bf` is one of them.
 *
 * This script answers the two questions the decision needs, and only those:
 *
 *   1. how many PENDING invitations on CASH campaigns carry a null offer, and
 *   2. which campaigns they belong to.
 *
 * **It writes nothing, and it has no `--apply`.** Correcting a stored offer is a money decision on a live
 * campaign - reissue at her rate, or cancel - so it is not a script's call to make. Reading the number is.
 *
 *   pnpm tsx scripts/invitation-without-amount.ts           # the count and the campaigns
 *   pnpm tsx scripts/invitation-without-amount.ts --json    # the same, for a record
 *
 * Needs a reachable database: DATABASE_URL, the same variable the API and the migrations read. It has not
 * been run against production, because the team has no documented path to do that yet.
 */
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db, schema } from '../src/db/db.js';
import { offersCash } from '../src/modules/campaigns/compensation.js';

const asJson = process.argv.includes('--json');

/**
 * Pending rows with no amount, on campaigns that pay cash.
 *
 * `offersCash` is applied in code rather than as `compensation = 'CASH'` in the query, so a third in-kind type
 * added later is counted here the day it exists instead of quietly joining the list of defects.
 */
async function pendingWithoutAmount() {
  const rows = await db
    .select({
      invitationId: schema.invitations.id,
      campaignId: schema.invitations.campaignId,
      campaignName: schema.campaigns.name,
      campaignStatus: schema.campaigns.status,
      compensation: schema.campaigns.compensation,
      currency: schema.campaigns.currency,
      brandId: schema.campaigns.brandId,
      brandName: schema.brands.name,
      expiresAt: schema.invitations.expiresAt,
      lateAddition: schema.invitations.lateAddition,
      createdAt: schema.invitations.createdAt,
    })
    .from(schema.invitations)
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
    .innerJoin(schema.brands, eq(schema.brands.id, schema.campaigns.brandId))
    .where(and(eq(schema.invitations.status, 'PENDING'), isNull(schema.invitations.offerNet)));

  return rows.filter((row) => offersCash(row.compensation));
}

/** How many PENDING cash invitations exist at all, so the count above has a denominator. */
async function pendingOnCashCampaigns() {
  const rows = await db
    .select({ compensation: schema.campaigns.compensation, count: sql<number>`count(*)::int` })
    .from(schema.invitations)
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
    .where(eq(schema.invitations.status, 'PENDING'))
    .groupBy(schema.campaigns.compensation);
  return rows.reduce((total, row) => (offersCash(row.compensation) ? total + row.count : total), 0);
}

async function main() {
  const now = new Date();
  const rows = await pendingWithoutAmount();
  const denominator = await pendingOnCashCampaigns();

  const byCampaign = new Map<
    string,
    { campaignId: string; campaignName: string; campaignStatus: string; brandName: string; currency: string; count: number; expired: number; late: number }
  >();
  for (const row of rows) {
    const entry = byCampaign.get(row.campaignId) ?? {
      campaignId: row.campaignId,
      campaignName: row.campaignName,
      campaignStatus: row.campaignStatus,
      brandName: row.brandName,
      currency: row.currency,
      count: 0,
      expired: 0,
      late: 0,
    };
    entry.count += 1;
    if (row.expiresAt !== null && row.expiresAt.getTime() <= now.getTime()) entry.expired += 1;
    if (row.lateAddition) entry.late += 1;
    byCampaign.set(row.campaignId, entry);
  }
  const campaigns = [...byCampaign.values()].sort((a, b) => b.count - a.count);

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          readAt: now.toISOString(),
          pendingCashInvitations: denominator,
          pendingWithoutAmount: rows.length,
          campaigns: campaigns.map((campaign) => ({
            campaignId: campaign.campaignId,
            name: campaign.campaignName,
            status: campaign.campaignStatus,
            brand: campaign.brandName,
            currency: campaign.currency,
            pendingWithoutAmount: campaign.count,
            expired: campaign.expired,
            lateAddition: campaign.late,
          })),
          invitations: rows.map((row) => ({
            id: row.invitationId,
            campaignId: row.campaignId,
            createdAt: row.createdAt?.toISOString() ?? null,
            expiresAt: row.expiresAt?.toISOString() ?? null,
            lateAddition: row.lateAddition,
          })),
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(`read at ${now.toISOString()}`);
  console.log('');
  console.log(`PENDING invitations on cash campaigns: ${denominator}`);
  console.log(`  of those, carrying no amount:        ${rows.length}`);
  console.log('');
  if (campaigns.length === 0) {
    console.log('No pending cash invitation carries a null offer.');
    return;
  }
  console.log('campaign                                    status              currency  pending  expired  late');
  for (const campaign of campaigns) {
    const name = campaign.campaignName.length > 40 ? campaign.campaignName.slice(0, 39) + '…' : campaign.campaignName;
    console.log(
      `${name.padEnd(42)} ${campaign.campaignStatus.padEnd(19)} ${campaign.currency.padEnd(9)} ${String(campaign.count).padStart(7)} ${String(campaign.expired).padStart(8)} ${String(campaign.late).padStart(5)}`,
    );
    console.log(`  ${campaign.campaignId}  ${campaign.brandName}`);
  }
  console.log('');
  console.log('Read only. Nothing here is changed: whether each row is reissued at her rate or cancelled is a');
  console.log('decision on a live campaign, not a script.');
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
