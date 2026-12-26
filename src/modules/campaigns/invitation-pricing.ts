import { and, eq } from 'drizzle-orm';
import { schema, type Db } from '../../db/db.js';
import { BadRequestException } from '@nestjs/common';
import { offersCash } from './compensation.js';

/**
 * What one invitation will offer, and where that number came from.
 *
 * Extracted so the wizard's money box and the invitations it later sends price a person the same way. The quote
 * endpoint cannot take prices from the client: the portal holds her profile rate and nothing per post type, so a
 * preview built from profile rates would differ from the offers the campaign then sends - on the screen where the
 * brand decides to commit. One function, two callers, so they cannot disagree by construction.
 */
type InfluencerRateType = typeof schema.influencerRates.$inferSelect['type'];

export type InvitationPrice = {
  influencerId: string;
  /** The offer in the campaign's currency, or null for a campaign that pays in kind. */
  offerNet: number | null;
  /** Which number it was: a request's own figure, her posted rate, the campaign's amount, or her profile rate. */
  offerSource: 'REQUEST' | 'POSTED_RATE' | 'CAMPAIGN_AMOUNT' | 'PROFILE_RATE' | 'NONE';
};

export type InvitationPriceRefusal = {
  influencerId: string;
  displayName: string | null;
  reason: 'NO_RATE' | 'RATE_CURRENCY_MISMATCH';
};

export type InvitationPricingInput = {
  paymentModel: string | null;
  amountPerInfluencer: number | null;
  currency: string;
  compensation: string | null;
  /**
   * The campaign's single post type, or null when it carries more than one.
   *
   * A campaign with one type prices a PER_INFLUENCER offer at her rate for that type; a campaign with several has
   * no single rate to read and uses its own amount. Null is the second case, not a missing input.
   */
  rateType: string | null;
  /** A figure the caller stated outright, when one was given. */
  offerNet?: number;
};

/**
 * Her posted rate for this post type, in the campaign's currency - or a refusal when she has one in another.
 *
 * The two cases are not the same and used to be answered identically. An influencer with **no** posted rate for
 * this type has not priced this work, and offering the campaign's own amount is the platform's intended offer.
 * An influencer whose rate exists **in another currency** has priced it, and substituting the campaign's default
 * for her number is a money surface stating something false: the offer looks normal and is not her price.
 */
async function postedRateOf(db: Db, influencerId: string, rateType: string | null, currency: string): Promise<number | null> {
  if (!rateType) return null;
  const rates = await db
    .select({ amountNet: schema.influencerRates.amountNet, currency: schema.influencerRates.currency })
    .from(schema.influencerRates)
    .where(
      and(
        eq(schema.influencerRates.influencerId, influencerId),
        // The column is an enum and the campaign's post type arrives as text from the campaign's own row.
        eq(schema.influencerRates.type, rateType as InfluencerRateType),
      ),
    );
  const inCampaignCurrency = rates.find((rate) => rate.currency === currency);
  if (inCampaignCurrency) return inCampaignCurrency.amountNet;
  const otherCurrency = rates[0];
  if (otherCurrency) {
    throw new BadRequestException({
      code: 'INFLUENCER_RATE_CURRENCY_MISMATCH',
      message: `سعرها مسجل بعملة ${otherCurrency.currency} والحملة بعملة ${currency}، فمش هنقدر نعرض عليها سعر من غير تحويل.`,
      influencerId,
      rateCurrency: otherCurrency.currency,
      campaignCurrency: currency,
    });
  }
  return null;
}

async function profileOf(db: Db, influencerId: string) {
  const [profile] = await db
    .select({
      displayName: schema.influencers.displayName,
      ratePerCampaignNet: schema.influencers.ratePerCampaignNet,
      rateCurrency: schema.influencers.rateCurrency,
    })
    .from(schema.influencers)
    .where(eq(schema.influencers.id, influencerId));
  return profile ?? null;
}

/**
 * Price a set of influencers the way their invitations will be priced.
 *
 * Returns the ones that could be priced and the ones that could not, by name and reason - a refusal is an answer,
 * and a zero in its place would be a number nobody chose.
 */
export async function priceInfluencers(
  db: Db,
  input: InvitationPricingInput,
  influencerIds: string[],
): Promise<{ priced: InvitationPrice[]; refused: InvitationPriceRefusal[] }> {
  const refused: InvitationPriceRefusal[] = [];
  const priced: InvitationPrice[] = [];
  for (const influencerId of influencerIds) {
    // A campaign that pays in kind offers no money at all: the gift or the voucher is the value, and an offer of
    // 0 would read as a price.
    if (input.offerNet === undefined && !offersCash(input.compensation ?? '')) {
      priced.push({ influencerId, offerNet: null, offerSource: 'NONE' });
      continue;
    }
    if (input.offerNet !== undefined) {
      priced.push({ influencerId, offerNet: input.offerNet, offerSource: 'REQUEST' });
      continue;
    }
    if (input.paymentModel === 'PER_INFLUENCER') {
      const herRate = await postedRateOf(db, influencerId, input.rateType, input.currency);
      priced.push({
        influencerId,
        offerNet: herRate ?? input.amountPerInfluencer,
        // Two different facts: her own price for this post type, or the campaign's own amount used because she
        // has never priced this work.
        offerSource: herRate === null ? 'CAMPAIGN_AMOUNT' : 'POSTED_RATE',
      });
      continue;
    }
    const profile = await profileOf(db, influencerId);
    // No conversion, no invented exchange rate: her rate is in a currency or it is not this campaign's.
    if (profile && profile.ratePerCampaignNet !== null && profile.rateCurrency !== input.currency) {
      refused.push({ influencerId, displayName: profile.displayName, reason: 'RATE_CURRENCY_MISMATCH' });
      continue;
    }
    if (!profile || profile.ratePerCampaignNet === null) {
      refused.push({ influencerId, displayName: profile?.displayName ?? null, reason: 'NO_RATE' });
      continue;
    }
    priced.push({ influencerId, offerNet: profile.ratePerCampaignNet, offerSource: 'PROFILE_RATE' });
  }
  return { priced, refused };
}
