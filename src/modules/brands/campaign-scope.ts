import { sql } from 'drizzle-orm';
import type { BrandContext } from '../../common/auth.types.js';
import { schema } from '../../db/db.js';

/**
 * The branch scope a read must honour, as one predicate.
 *
 * `BrandContext.branchIds` is already resolved by the guard: brand-wide roles carry every branch, and a branch staff
 * member carries hers alone. A read that filters on `brand_id` and stops there is therefore correct only while every
 * role that reaches it happens to be brand-wide - which is true today and stops being true the moment a scoped grant
 * exists. Then a branch staff member would see the whole brand's numbers under a branch label, which is worse than
 * the 403 she gets now.
 *
 * Two shapes, because two facts live at two levels: a campaign belongs to branches through `campaign_branches`, and
 * an invitation belongs to one branch directly. Returns null when the caller is brand-wide, so a brand-wide read
 * keeps exactly the query it had.
 */
export function campaignScopeOf(ctx: BrandContext) {
  if (ctx.role !== 'BRANCH_STAFF' || ctx.branchIds.length === 0) return null;
  return sql`exists (select 1 from campaign_branches cb where cb.campaign_id = ${schema.campaigns.id} and cb.branch_id in (${sql.join(
    ctx.branchIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}))`;
}

/** The same scope for a raw statement that aliases `campaigns` as `c`. */
export function campaignScopeSql(ctx: BrandContext, alias: string) {
  if (ctx.role !== 'BRANCH_STAFF' || ctx.branchIds.length === 0) return sql`true`;
  return sql`exists (select 1 from campaign_branches cb where cb.campaign_id = ${sql.raw(alias)}.id and cb.branch_id in (${sql.join(
    ctx.branchIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}))`;
}
