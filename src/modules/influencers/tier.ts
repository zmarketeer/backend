/**
 * الفئة, earned from the bands the platform configures, at read time.
 *
 * The bands live in settings and carry two thresholds each: a follower floor and an engagement floor.
 * A profile qualifies for a band when it meets both, and its tier is the highest band it qualifies for,
 * so a bigger and better-engaged profile can never land below a smaller one. Someone who meets no band
 * at all takes the least demanding band as the floor: the platform still has to call them something,
 * and "no tier" is not a state the product has.
 *
 * The stored `influencers.tier` column is no longer the answer. It was hand-set, and a hand-set label
 * beside a threshold nobody reads is a setting that lies; a tier is now a function of the numbers the
 * platform already shows on the card.
 */
export interface TierBand {
  name: string;
  minFollowers: number;
  minEngagementRate: number;
}

export interface TierInput {
  followers: number | null;
  engagementRate: number | null;
}

const byDemand = (a: TierBand, b: TierBand) =>
  b.minFollowers - a.minFollowers || b.minEngagementRate - a.minEngagementRate;

export function tierForBands(bands: readonly TierBand[], profile: TierInput): string | null {
  if (bands.length === 0) return null;
  const followers = profile.followers ?? 0;
  // A profile with no engagement reading has no engagement, not a perfect one: the floor is zero, so a
  // band that asks for engagement is not won by a missing number.
  const engagement = profile.engagementRate ?? 0;
  const qualifying = bands
    .filter((band) => followers >= band.minFollowers && engagement >= band.minEngagementRate)
    .sort(byDemand);
  if (qualifying.length > 0) return qualifying[0].name;
  // The floor: the least demanding band, for a profile that meets none.
  return [...bands].sort((a, b) => byDemand(b, a))[0]?.name ?? null;
}
