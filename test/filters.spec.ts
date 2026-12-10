import { describe, expect, it } from 'vitest';
import { campaignStatus } from '../src/db/schema/enums.js';
import { campaignSearchSchema, campaignStatusFilter } from '../src/modules/campaigns/campaigns.service.js';

/**
 * A list filter that names its own subset of an enum the code already owns falls behind it silently.
 *
 * The campaign filter did: AWAITING_PAYMENT was a real status, the portal asked for it on the billing
 * page, and the filter answered 400 because the list beside the enum was written by hand and never
 * updated. These cases hold the filter to the enum itself, so the next status added to the state
 * machine is accepted the day it exists rather than the day someone remembers the filter.
 */
describe('the campaign status filter', () => {
  it('accepts every status the state machine owns', () => {
    for (const status of campaignStatus.enumValues) {
      expect(campaignStatusFilter.parse(status)).toBe(status);
      expect(campaignSearchSchema.parse({ status }).status).toBe(status);
    }
  });

  it('accepts AWAITING_PAYMENT, the value the billing page asks for', () => {
    expect(campaignSearchSchema.parse({ status: 'AWAITING_PAYMENT' }).status).toBe('AWAITING_PAYMENT');
  });

  it('still refuses a value that is not a campaign status', () => {
    expect(() => campaignSearchSchema.parse({ status: 'PENDING' })).toThrow();
  });
});
