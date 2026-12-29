import { and, eq } from 'drizzle-orm';
import { asHHMM } from '../../common/local-day.js';
import { schema } from '../../db/db.js';
import type { Executor } from '../notifications/notifications.service.js';

/**
 * One window's identity inside a branch: the weekday and the two wall-clock times.
 *
 * The two tables that hold a window - the branch's own `visit_windows` and a campaign's chosen
 * `campaign_branch_slots` - name the same thing with different column names (`day_of_week` against
 * `weekday`), so the comparison goes through one function rather than being written twice and drifting.
 */
export function windowKey(dayOfWeek: number, startsAt: string, endsAt: string): string {
  return `${dayOfWeek}|${asHHMM(startsAt)}|${asHHMM(endsAt)}`;
}

/**
 * The windows a campaign offers at one of its branches.
 *
 * The branch's own hours are the floor - a visit cannot happen when the branch is shut - but a campaign can
 * offer less. Step one of the wizard draws the branch's visit windows as toggles and the brand picks which of
 * them this campaign uses; those picks live in `campaign_branch_slots`, one row per weekday and window. This
 * narrows the branch's rows to them, so the influencer is offered only what the brand chose rather than the
 * branch's whole week.
 *
 * A branch the campaign included without choosing anything keeps its own hours: that table's own comment says
 * a branch can be in a campaign with no window, and refusing her every window would be a worse answer than
 * offering the branch's day.
 */
export async function narrowToCampaignWindows<T extends { dayOfWeek: number; startsAt: string; endsAt: string }>(
  exec: Executor,
  campaignId: string,
  branchId: string,
  windows: T[],
): Promise<T[]> {
  if (windows.length === 0) return windows;
  const chosen = await exec
    .select({
      weekday: schema.campaignBranchSlots.weekday,
      startsAt: schema.campaignBranchSlots.startsAt,
      endsAt: schema.campaignBranchSlots.endsAt,
    })
    .from(schema.campaignBranchSlots)
    .where(
      and(
        eq(schema.campaignBranchSlots.campaignId, campaignId),
        eq(schema.campaignBranchSlots.branchId, branchId),
      ),
    );
  if (chosen.length === 0) return windows;
  const allowed = new Set(chosen.map((row) => windowKey(row.weekday, row.startsAt, row.endsAt)));
  return windows.filter((window) => allowed.has(windowKey(window.dayOfWeek, window.startsAt, window.endsAt)));
}
