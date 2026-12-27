/**
 * A campaign that has closed cannot leave a coverage undecided: a PENDING or revision-requested
 * coverage under a COMPLETED campaign is a state the product never reaches, so the seed must not
 * create it either.
 */
export type CoverageStatus = 'APPROVED' | 'PENDING' | 'REVISION_REQUESTED' | 'REJECTED';
/** The same set as a value, for the schemas that have to enumerate it rather than name it. */
export const COVERAGE_STATUSES = ['APPROVED', 'PENDING', 'REVISION_REQUESTED', 'REJECTED'] as const;
// The same set the campaign_status enum carries: a campaign that is still waiting for approval is
// not closed, so it leaves coverages undecided like any running campaign does.
export type CampaignStatus =
  | 'DRAFT'
  | 'AWAITING_APPROVAL'
  | 'AWAITING_PAYMENT'
  | 'ACTIVE'
  | 'PAUSED'
  | 'COMPLETED'
  | 'CANCELED';

/** `roll` is a value in [0, 1), so the pick is deterministic and testable. */
export function coverageStatusFor(campaignStatus: CampaignStatus, roll: number): CoverageStatus {
  const open: CoverageStatus[] = ['APPROVED', 'APPROVED', 'PENDING', 'REVISION_REQUESTED', 'REJECTED'];
  const closed: CoverageStatus[] = ['APPROVED', 'APPROVED', 'APPROVED', 'REJECTED'];
  const table = campaignStatus === 'COMPLETED' ? closed : open;
  return table[Math.min(table.length - 1, Math.floor(roll * table.length))];
}
