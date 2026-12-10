import { describe, expect, it } from 'vitest';
import { tierForBands } from '../src/modules/influencers/tier.js';

/**
 * الفئة is a function of the configured bands, not a column.
 *
 * The bands carry two floors each, and a profile earns the highest band it meets both of. The floor
 * band catches everyone else, because the product has no "no tier" state. These are the cases the
 * stored column could never get right, since nobody recomputed it when a channel grew.
 */
const BANDS = [
  { name: 'A', minFollowers: 100000, minEngagementRate: 3 },
  { name: 'B', minFollowers: 25000, minEngagementRate: 2 },
  { name: 'C', minFollowers: 0, minEngagementRate: 0 },
];

describe('tierForBands', () => {
  it('gives the highest band a profile meets both floors of', () => {
    expect(tierForBands(BANDS, { followers: 250000, engagementRate: 5 })).toBe('A');
    expect(tierForBands(BANDS, { followers: 30000, engagementRate: 2.5 })).toBe('B');
  });

  it('does not award a band on followers alone, or on engagement alone', () => {
    // Reach without engagement is not a bigger tier, and engagement without reach is not either. With
    // these bands a 500k profile at 1% meets neither A (3%) nor B (2%), so it takes the floor: the
    // rule is every threshold of a band, and the configured bands are what they are.
    expect(tierForBands(BANDS, { followers: 500000, engagementRate: 1 })).toBe('C');
    expect(tierForBands(BANDS, { followers: 1000, engagementRate: 9 })).toBe('C');
  });

  it('falls to the least demanding band for someone who meets none', () => {
    expect(tierForBands(BANDS, { followers: 10, engagementRate: 0 })).toBe('C');
  });

  it('treats a missing reading as no engagement, never as a pass', () => {
    // A profile with no engagement figure must not win a band that asks for engagement.
    expect(tierForBands(BANDS, { followers: 200000, engagementRate: null })).toBe('C');
    expect(tierForBands(BANDS, { followers: null, engagementRate: null })).toBe('C');
  });

  it('follows the configured bands rather than the names it expects', () => {
    const renamed = [
      { name: 'GOLD', minFollowers: 5000, minEngagementRate: 1 },
      { name: 'SILVER', minFollowers: 0, minEngagementRate: 0 },
    ];
    expect(tierForBands(renamed, { followers: 6000, engagementRate: 2 })).toBe('GOLD');
    expect(tierForBands(renamed, { followers: 10, engagementRate: 0 })).toBe('SILVER');
  });

  it('answers null when no band is configured', () => {
    expect(tierForBands([], { followers: 100, engagementRate: 1 })).toBeNull();
  });
});
