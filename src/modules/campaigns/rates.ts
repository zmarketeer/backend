/**
 * Which country a campaign's rates resolve from, and what those rates are.
 *
 * The country comes from the campaign's own branches, never from the brand's organization and never from
 * a city. A campaign is created against branches of exactly one country - `resolveCurrency` refuses a
 * selection that spans two - so every branch of a campaign names the same country, and that is the one
 * its fee and VAT resolve from. Reading it from the organization would price a campaign in Cairo with a
 * Riyadh rate the moment one brand operates in both.
 *
 * The fee falls back to the global `billing.feeRateBp` when a country has no rate of its own, so a
 * campaign is never priced at a fee of zero because nobody got round to setting the country. VAT has no
 * such fallback: it is on or off per country, and when it is on with no rate set there is no rate to
 * charge, which is reported rather than guessed.
 */
export type CountryRateRow = {
  countryCode: string;
  feeRateBp: number | null;
  taxRateBp: number | null;
  vatEnabled: boolean;
  giftFeeAmount?: number | null;
};

export type ResolvedRates = {
  countryCode: string | null;
  feeRateBp: number | null;
  /** Where the fee came from, so a screen can say it and a report can prove it. */
  feeRateSource: 'country' | 'global' | 'unset';
  vatRateBp: number | null;
  /** The fixed fee a gift campaign charges per participating influencer, null when the country has none. */
  giftFeeAmount: number | null;
};

export function resolveRates(country: CountryRateRow | null, globalFeeRateBp: number | null): ResolvedRates {
  const feeRateBp = country?.feeRateBp ?? globalFeeRateBp ?? null;
  const feeRateSource: ResolvedRates['feeRateSource'] =
    country?.feeRateBp != null ? 'country' : globalFeeRateBp != null ? 'global' : 'unset';
  const vatRateBp = country?.vatEnabled ? (country.taxRateBp ?? null) : null;
  return {
    countryCode: country?.countryCode ?? null,
    feeRateBp,
    feeRateSource,
    vatRateBp,
    giftFeeAmount: country?.giftFeeAmount ?? null,
  };
}

/**
 * The single country a set of campaign branches names.
 *
 * Refuses rather than picks when the set names more than one: a campaign cannot be priced in two
 * countries, and quietly taking the first would put the wrong rate on a real invoice.
 */
export function singleCountry(codes: (string | null)[]): string | null {
  const distinct = [...new Set(codes.filter((c): c is string => !!c))];
  if (distinct.length > 1) {
    throw new Error(`Campaign spans more than one country: ${distinct.join(', ')}`);
  }
  return distinct[0] ?? null;
}

/**
 * The base VAT is charged on: the influencer cost plus the platform's service fee.
 *
 * Settled by Ahmed on 2026-12-12 with a worked example - 10,000 cost, 10% fee, 14% VAT gives 12,540, which
 * is only true when VAT is charged on the fee too. The whole money rule is
 *   influencerCost = sum of agreed prices
 *   serviceFee    = feeRate x influencerCost
 *   vatAmount     = vatRate x (influencerCost + serviceFee)
 *   total         = influencerCost + serviceFee + vatAmount
 * and it lives in this function so there is one place to read it.
 */
export function vatBase(input: { influencerCost: number; serviceFee: number | null }): number {
  return input.influencerCost + (input.serviceFee ?? 0);
}

/** The VAT amount for a base and a rate, or null when the country charges no VAT. */
export function vatAmountFor(base: number, vatRateBp: number | null): number | null {
  if (vatRateBp === null) return null;
  return Math.round((base * vatRateBp) / 10_000);
}
