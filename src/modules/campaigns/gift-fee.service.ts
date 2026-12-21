import { and, eq } from 'drizzle-orm';
import { schema, type Db } from '../../db/db.js';
import type { GiftFeeOutcome } from '../../db/schema/core.js';
import { offersCash } from './compensation.js';
import { resolveRates, singleCountry, vatAmountFor, vatBase } from './rates.js';
import { SettingsService } from '../platform/settings.service.js';

/**
 * The gift fee, as a ledger row per participant rather than as arithmetic over a count.
 *
 * A gift campaign charges a fixed amount per participating influencer. Until this existed, the fee lived only
 * inside two computations - the campaign payment and the late-addition top-up - each multiplying whatever count
 * it happened to have. Nothing recorded which participant had been charged, so a second computation over the
 * same person could not be refused; it could only be argued about, and a receipt could not be audited against
 * the people it covered.
 *
 * The row is written when a participant settles: she accepts, she is a no-show, or her invitation expires.
 * Ahmed's rule is that the campaign's value is computed after the influencers accept, are absent, or the
 * invitation period ends, so that set is the one the fee is charged over.
 *
 * Idempotent by constraint, not by a check: the unique index on `invitation_id` refuses the second write, and
 * this function reports the existing row instead of throwing, because two paths reaching the same settled
 * participant is a normal race rather than an error.
 */

export type GiftFeeCharge = {
  invitationId: string;
  campaignId: string;
  outcome: GiftFeeOutcome;
  amount: number;
  vatAmount: number | null;
  currency: string;
};

type Handle = Db | Parameters<Parameters<Db['transaction']>[0]>[0];

/**
 * Writes the fee row for one settled participant, or reports the one that already exists.
 *
 * Returns null when there is nothing to charge: a cash campaign charges a percentage instead, and a country
 * with no gift fee has no amount to record - the campaign cannot be priced there at all, which is a refusal
 * the payment path already makes.
 */
export async function chargeGiftFeeForInvitation(
  db: Handle,
  invitationId: string,
  settings: SettingsService,
  outcome: GiftFeeOutcome,
  at = new Date(),
): Promise<GiftFeeCharge | null> {
  const [row] = await db
    .select({
      campaignId: schema.invitations.campaignId,
      currency: schema.campaigns.currency,
      compensation: schema.campaigns.compensation,
    })
    .from(schema.invitations)
    .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
    .where(eq(schema.invitations.id, invitationId));
  if (!row) return null;
  // A cash campaign's fee is a percentage of the influencer cost, computed on the receipt: there is no
  // per-head amount to record.
  if (offersCash(row.compensation)) return null;

  const codes = await db
    .select({ countryCode: schema.branches.countryCode })
    .from(schema.campaignBranches)
    .innerJoin(schema.branches, eq(schema.branches.id, schema.campaignBranches.branchId))
    .where(eq(schema.campaignBranches.campaignId, row.campaignId));
  const countryCode = singleCountry(codes.map((entry) => entry.countryCode));
  const [country] = countryCode
    ? await db
        .select({
          countryCode: schema.countries.code,
          feeRateBp: schema.countries.feeRateBp,
          taxRateBp: schema.countries.taxRateBp,
          vatEnabled: schema.countries.vatEnabled,
          giftFeeAmount: schema.countries.giftFeeAmount,
        })
        .from(schema.countries)
        .where(eq(schema.countries.code, countryCode))
    : [];
  const global = await settings.get('billing');
  const rates = resolveRates(country ?? null, global.feeRateBp);
  // No fee in this country: nothing to record. The payment path refuses such a campaign by name
  // (`GIFT_FEE_NOT_SET`), so this is not a silent zero - it is the absence of a price.
  if (rates.giftFeeAmount === null) return null;

  const vatAmount = vatAmountFor(vatBase({ influencerCost: 0, serviceFee: rates.giftFeeAmount }), rates.vatRateBp);
  const [written] = await db
    .insert(schema.campaignGiftFeeCharges)
    .values({
      campaignId: row.campaignId,
      invitationId,
      currency: row.currency,
      outcome,
      amount: rates.giftFeeAmount,
      vatAmount,
      chargedAt: at,
    })
    // The guard is the index, not this clause: a second path reaching the same participant must not write a
    // second charge, and the unique index on invitation_id is what makes that impossible rather than unlikely.
    .onConflictDoNothing()
    .returning({
      amount: schema.campaignGiftFeeCharges.amount,
      vatAmount: schema.campaignGiftFeeCharges.vatAmount,
      currency: schema.campaignGiftFeeCharges.currency,
      outcome: schema.campaignGiftFeeCharges.outcome,
    });

  if (written) {
    return { invitationId, campaignId: row.campaignId, ...written };
  }
  const [existing] = await db
    .select({
      amount: schema.campaignGiftFeeCharges.amount,
      vatAmount: schema.campaignGiftFeeCharges.vatAmount,
      currency: schema.campaignGiftFeeCharges.currency,
      outcome: schema.campaignGiftFeeCharges.outcome,
    })
    .from(schema.campaignGiftFeeCharges)
    .where(eq(schema.campaignGiftFeeCharges.invitationId, invitationId));
  return existing ? { invitationId, campaignId: row.campaignId, ...existing } : null;
}

/**
 * What the ledger holds for a campaign, split by how each participant settled.
 *
 * It is a record, not a bill. Which outcomes are billable is unanswered - the fee is per *participating*
 * influencer, and whether a no-show or an expired invitation is participation is Ahmed's decision - so this
 * returns the facts with their totals and nothing here sums them into an invoice.
 */
export async function giftFeeChargedFor(
  db: Db,
  campaignId: string,
): Promise<{ participants: number; amount: number; vatAmount: number; byOutcome: Record<GiftFeeOutcome, { participants: number; amount: number; vatAmount: number }> }> {
  const rows = await db
    .select({
      outcome: schema.campaignGiftFeeCharges.outcome,
      amount: schema.campaignGiftFeeCharges.amount,
      vatAmount: schema.campaignGiftFeeCharges.vatAmount,
    })
    .from(schema.campaignGiftFeeCharges)
    .where(and(eq(schema.campaignGiftFeeCharges.campaignId, campaignId)));
  const empty = () => ({ participants: 0, amount: 0, vatAmount: 0 });
  const byOutcome: Record<GiftFeeOutcome, { participants: number; amount: number; vatAmount: number }> = {
    ACCEPTED: empty(),
    NO_SHOW: empty(),
    EXPIRED: empty(),
  };
  for (const row of rows) {
    const bucket = byOutcome[row.outcome];
    bucket.participants += 1;
    bucket.amount += row.amount;
    bucket.vatAmount += row.vatAmount ?? 0;
  }
  return {
    participants: rows.length,
    amount: rows.reduce((total, row) => total + row.amount, 0),
    vatAmount: rows.reduce((total, row) => total + (row.vatAmount ?? 0), 0),
    byOutcome,
  };
}
