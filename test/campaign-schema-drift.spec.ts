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

/**
 * Fields that exist at creation and deliberately cannot be changed afterwards, each with its reason.
 *
 * Empty now, and the reason is worth keeping: the money terms (`paymentModel`, `compensation`,
 * `amountPerInfluencer`) and `deliverables` were here because changing them under a campaign that had
 * already been priced would rewrite what a brand agreed to pay. The draft lifecycle made that impossible
 * instead of forbidden - `update()` refuses any campaign that is not `DRAFT`, and pricing happens after
 * submit - so the wizard's money step can be saved, which it could not before, and the risk the list was
 * guarding no longer exists. A field belongs here only while something real still stops it being editable.
 */
const CREATE_ONLY: Record<string, string> = {};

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
