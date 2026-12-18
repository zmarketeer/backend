import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { schema } from '../src/db/db.js';
import { createCampaignSchema, updateCampaignSchema } from '../src/modules/campaigns/campaigns.service.js';

/**
 * The two campaign schemas are one rule written twice, and they had drifted.
 *
 * `invitationDeadline` was in create and not in update, so the portal's edit screen offered the field, the
 * PATCH returned success, and the column kept its old value - a control that claimed something nothing
 * performed, on the date that decides whether an invitation is alive. Nothing caught it because nothing
 * compared the pair.
 *
 * This compares them. A field the campaign row owns and a brand can set when creating must be settable when
 * editing, unless it is named below with the reason it is not.
 */

/** Fields that exist at creation and deliberately cannot be changed afterwards, each with its reason. */
const CREATE_ONLY: Record<string, string> = {
  // The money terms. Changing them under a campaign that has already been priced would rewrite what a brand
  // agreed to pay and what the fee was charged on, so they are fixed at creation and a different campaign is
  // the way to express a different deal.
  paymentModel: 'fixes the pricing shape the campaign was quoted on',
  compensation: 'cash or gift decides how every invitation is priced',
  amountPerInfluencer: 'the per-influencer figure the fee was charged on',
  // Copied onto each invitation when it is sent, so the campaign's copy is the authoring original: editing it
  // after invitations exist would change what future invitations say and leave the sent ones disagreeing.
  deliverables: 'snapshotted onto invitations at send time',
};

/** Fields an update accepts that creation does not. Empty, and asserted empty so an addition must be argued. */
const UPDATE_ONLY: Record<string, string> = {};

// Zod keeps the shape on the object even after .refine/.superRefine, which is what makes the two comparable
// without parsing anything.
const shapeOf = (schemaUnderTest: z.ZodObject<z.ZodRawShape>): Set<string> =>
  new Set(Object.keys(schemaUnderTest.shape));

const campaignColumnNames = (): string[] =>
  Object.entries(schema.campaigns)
    .filter(([, value]) => value && typeof value === 'object' && 'name' in (value as object) && 'dataType' in (value as object))
    .map(([property]) => property);

describe('the campaign create and update schemas agree on what a brand can change', () => {
  it('exposes every editable campaign column on both, and names the ones it does not', () => {
    const createKeys = shapeOf(createCampaignSchema);
    const updateKeys = shapeOf(updateCampaignSchema);
    const columns = new Set(campaignColumnNames());

    // The list only earns its name if every entry is a real column and really is missing from update.
    for (const field of Object.keys(CREATE_ONLY)) {
      expect(columns.has(field), `${field} is listed as create-only but is not a campaign column`).toBe(true);
      expect(createKeys.has(field), `${field} is listed as create-only but creation does not accept it`).toBe(true);
      expect(updateKeys.has(field), `${field} is listed as create-only but update now accepts it - remove it from the list`).toBe(false);
    }

    const drifting = [...createKeys]
      .filter((field) => columns.has(field))
      .filter((field) => !updateKeys.has(field) && !(field in CREATE_ONLY));

    expect(
      drifting,
      'these campaign columns can be set at creation and silently cannot be changed afterwards; add them to the update schema or to CREATE_ONLY with a reason',
    ).toEqual([]);
  });

  it('has no field an update accepts that creation refuses, unless it is named', () => {
    const createKeys = shapeOf(createCampaignSchema);
    const updateKeys = shapeOf(updateCampaignSchema);
    const unexpected = [...updateKeys].filter((field) => !createKeys.has(field) && !(field in UPDATE_ONLY));
    expect(unexpected, 'an update accepts a field creation does not; that is a screen with a control nothing sets').toEqual([]);
  });
});
