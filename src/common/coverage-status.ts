/**
 * A campaign that has closed cannot leave a coverage undecided: a PENDING or revision-requested
 * coverage under a COMPLETED campaign is a state the product never reaches, so the seed must not
 * create it either.
 */
export type CoverageStatus = 'APPROVED' | 'PENDING' | 'REVISION_REQUESTED' | 'REJECTED';
export type CampaignStatus = 'DRAFT' | 'ACTIVE' | 'PAUSED' | 'COMPLETED' | 'CANCELED';

/** `roll` is a value in [0, 1), so the pick is deterministic and testable. */
export function coverageStatusFor(campaignStatus: CampaignStatus, roll: number): CoverageStatus {
  const open: CoverageStatus[] = ['APPROVED', 'APPROVED', 'PENDING', 'REVISION_REQUESTED', 'REJECTED'];
  const closed: CoverageStatus[] = ['APPROVED', 'APPROVED', 'APPROVED', 'REJECTED'];
  const table = campaignStatus === 'COMPLETED' ? closed : open;
  return table[Math.min(table.length - 1, Math.floor(roll * table.length))];
}
