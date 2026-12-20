import type { campaignCompensation } from '../../db/schema/enums.js';

export type CompensationValue = (typeof campaignCompensation.enumValues)[number];

/**
 * Whether the campaign pays the influencer money.
 *
 * CASH does. GIFT and VOUCHER do not: the gift or the voucher is the value, the influencer's offer is null
 * rather than zero, and the platform's revenue is the fixed fee per participating influencer. Every money
 * decision asks this one question instead of testing for `'GIFT'`, so a third in-kind type could not arrive
 * with a money model of its own: the settlement path, the pricing path, the offer builder and the top-up
 * checks all move together or not at all.
 */
export function offersCash(compensation: string): boolean {
  return compensation === 'CASH';
}
