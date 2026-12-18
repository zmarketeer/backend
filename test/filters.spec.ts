import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { campaignStatus } from '../src/db/schema/enums.js';
import { campaignSearchSchema, campaignStatusFilter } from '../src/modules/campaigns/campaigns.service.js';
import { compileFilter, filterNodeSchema } from '../src/modules/influencers/filters.js';
import { profilePatch } from '../src/modules/influencers/influencers.controller.js';
import { GENDERS } from '../src/modules/platform/settings-shapes.js';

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

/**
 * The same shape on a write schema: her profile patch named MALE and FEMALE by hand while the taxonomy
 * owns OTHER, so a person the platform classified as OTHER could not save her own profile.
 */
describe('the influencer profile patch', () => {
  it('accepts every gender the taxonomy owns', () => {
    for (const gender of GENDERS) {
      expect(profilePatch.parse({ gender }).gender).toBe(gender);
    }
  });

  it('accepts OTHER, the value the hand-written pair refused', () => {
    expect(profilePatch.parse({ gender: 'OTHER' }).gender).toBe('OTHER');
  });

  it('still refuses a value the taxonomy does not own', () => {
    expect(() => profilePatch.parse({ gender: 'UNKNOWN' })).toThrow();
  });
});

describe('influencer category filter compilation', () => {
  const dialect = new PgDialect();
  const ctx = { brandId: '00000000-0000-4000-8000-000000000001' };

  it('compiles category with op=in using jsonb ?| array[...]::text[]', () => {
    const node = filterNodeSchema.parse({ type: 'condition', field: 'category', op: 'in', value: ['Food', 'Tech'] });
    const compiled = dialect.sqlToQuery(compileFilter(node, ctx));
    expect(compiled.sql).toContain('?| array[');
    expect(compiled.sql).toContain('::text[]');
    expect(compiled.params).toEqual(['Food', 'Tech']);
  });

  it('compiles category with op=eq using jsonb ?| array[...]::text[]', () => {
    const node = filterNodeSchema.parse({ type: 'condition', field: 'category', op: 'eq', value: 'Food' });
    const compiled = dialect.sqlToQuery(compileFilter(node, ctx));
    expect(compiled.sql).toContain('?| array[');
    expect(compiled.params).toEqual(['Food']);
  });
});
