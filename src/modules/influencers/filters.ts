import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { schema } from '../../db/db.js';

export const PLATFORMS = ['INSTAGRAM', 'TIKTOK', 'SNAPCHAT', 'YOUTUBE', 'X', 'FACEBOOK'] as const;
export const LICENSE_STATUSES = ['NONE', 'PENDING', 'VERIFIED', 'REJECTED', 'EXPIRED'] as const;

export type FilterGroup =
  | 'platform'
  | 'demographics'
  | 'location'
  | 'category'
  | 'performance'
  | 'pricing'
  | 'verification'
  | 'campaignInformation';

type FieldKind = 'number' | 'string' | 'enum' | 'boolean' | 'date' | 'enumArray';

interface FieldDef {
  group: FilterGroup;
  kind: FieldKind;
  values?: readonly string[];
  label: string;
}

export const FIELDS: Record<string, FieldDef> = {
  platform: { group: 'platform', kind: 'enumArray', values: PLATFORMS, label: 'Platform' },
  gender: { group: 'demographics', kind: 'enum', values: ['MALE', 'FEMALE'], label: 'Gender' },
  age: { group: 'demographics', kind: 'number', label: 'Age' },
  countryCode: { group: 'location', kind: 'string', label: 'Country' },
  city: { group: 'location', kind: 'string', label: 'City' },
  category: { group: 'category', kind: 'string', label: 'Content category' },
  // The formats a profile publishes in, as the profile itself records them. A brand's discovery rail
  // filters by "content type" and had no field to filter on, so the control could not be drawn.
  contentProfile: { group: 'category', kind: 'string', label: 'Content format' },
  followers: { group: 'performance', kind: 'number', label: 'Followers' },
  engagementRate: { group: 'performance', kind: 'number', label: 'Engagement rate' },
  ratePerCampaignNet: { group: 'pricing', kind: 'number', label: 'Net rate per campaign' },
  rateCurrency: { group: 'pricing', kind: 'string', label: 'Rate currency' },
  isVerified: { group: 'verification', kind: 'boolean', label: 'Verified' },
  licenseStatus: { group: 'verification', kind: 'enum', values: LICENSE_STATUSES, label: 'License status' },
  completedCampaigns: { group: 'campaignInformation', kind: 'number', label: 'Completed campaigns' },
  lastCampaignAt: { group: 'campaignInformation', kind: 'date', label: 'Last campaign date' },
  workedWithBrand: { group: 'campaignInformation', kind: 'boolean', label: 'Worked with this brand' },
};

export const OPS_BY_KIND: Record<FieldKind, readonly Op[]> = {
  number: ['eq', 'gte', 'lte'],
  string: ['eq', 'in'],
  enum: ['eq', 'in'],
  boolean: ['eq'],
  date: ['gte', 'lte'],
  enumArray: ['includesAny'],
};

export type Op = 'eq' | 'in' | 'gte' | 'lte' | 'includesAny';

export type FilterNode =
  | { type: 'condition'; field: string; op: Op; value: unknown }
  | { type: 'and' | 'or'; children: FilterNode[] }
  | { type: 'not'; child: FilterNode };

function conditionSchema() {
  return z
    .object({
      type: z.literal('condition'),
      field: z.string().refine((f) => f in FIELDS, { message: 'Unknown filter field' }),
      op: z.enum(['eq', 'in', 'gte', 'lte', 'includesAny']),
      value: z.unknown(),
    })
    .superRefine((node, ctx) => {
      const def = FIELDS[node.field];
      if (!def) return;
      if (!OPS_BY_KIND[def.kind].includes(node.op)) {
        ctx.addIssue({ code: 'custom', message: `Operator ${node.op} is not valid for ${node.field}` });
        return;
      }
      const check = (schemaFor: z.ZodTypeAny) => {
        const parsed = schemaFor.safeParse(node.value);
        if (!parsed.success) ctx.addIssue({ code: 'custom', message: `Invalid value for ${node.field}` });
      };
      switch (def.kind) {
        case 'number':
          return check(z.number().finite());
        case 'boolean':
          return check(z.boolean());
        case 'date':
          return check(z.string().datetime().or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)));
        case 'string':
          return check(node.op === 'in' ? z.array(z.string().min(1)).min(1) : z.string().min(1));
        case 'enum': {
          const allowed = z.enum(def.values as [string, ...string[]]);
          return check(node.op === 'in' ? z.array(allowed).min(1) : allowed);
        }
        case 'enumArray': {
          const allowed = z.enum(def.values as [string, ...string[]]);
          return check(z.array(allowed).min(1));
        }
      }
    });
}

export const filterNodeSchema: z.ZodType<FilterNode> = z.lazy(() =>
  z.union([
    conditionSchema() as unknown as z.ZodType<FilterNode>,
    z.object({ type: z.literal('and'), children: z.array(filterNodeSchema).min(1) }) as unknown as z.ZodType<FilterNode>,
    z.object({ type: z.literal('or'), children: z.array(filterNodeSchema).min(1) }) as unknown as z.ZodType<FilterNode>,
    z.object({ type: z.literal('not'), child: filterNodeSchema }) as unknown as z.ZodType<FilterNode>,
  ]),
);

const mentionsPlatform = (node: FilterNode): boolean =>
  node.type === 'condition'
    ? node.field === 'platform'
    : node.type === 'not'
      ? mentionsPlatform(node.child)
      : node.children.some(mentionsPlatform);

/** A platform condition under an `or` or a `not` cannot be lifted out without changing what was asked. */
const platformOnlyUnderAnd = (node: FilterNode): boolean =>
  node.type === 'condition'
    ? true
    : node.type === 'not'
      ? !mentionsPlatform(node.child)
      : node.type === 'or'
        ? !node.children.some(mentionsPlatform)
        : node.children.every(platformOnlyUnderAnd);

/**
 * The same filter with its platform conditions removed, for the rail's per-platform counts.
 *
 * A facet count answers "how many would there be if I picked this one", so the field being counted must not
 * be part of its own count. With the platform filter left in, picking Instagram sets every other platform to
 * zero and the rail stops being a way to switch between them. Every other condition stays, because a count
 * that ignored them would offer a platform the rest of the filter excludes.
 *
 * Returns the filter unchanged when a platform condition sits under an `or` or a `not`: lifting a branch out
 * of an `or` would count rows the caller never asked for, and dropping a `not` would count its opposite.
 * Returns undefined when nothing is left, which means "no filter" - the counts then describe every profile,
 * which is what a rail that has only a platform chosen should show.
 */
export function withoutPlatform(node: FilterNode): FilterNode | undefined {
  if (!platformOnlyUnderAnd(node)) return node;

  const strip = (current: FilterNode): FilterNode | undefined => {
    if (current.type === 'condition') return current.field === 'platform' ? undefined : current;
    if (current.type === 'not') return current;
    const children = current.children.map(strip).filter((child): child is FilterNode => child !== undefined);
    if (children.length === 0) return undefined;
    if (children.length === 1) return children[0];
    return { type: current.type, children };
  };

  return strip(node);
}

/** Qualified reference to the outer row: an unqualified "id" inside a subquery binds to the subquery table. */
const OUTER_ID = sql.raw('influencers.id');
const followersExpr = sql<number>`(select coalesce(max(a.followers), 0) from influencer_accounts a where a.influencer_id = ${OUTER_ID})`;
const engagementExpr = sql<number>`(select coalesce(max(a.engagement_rate), 0) from influencer_accounts a where a.influencer_id = ${OUTER_ID})`;
const ageExpr = sql<number>`(extract(year from now()) - ${schema.influencers.birthYear})`;
const completedExpr = sql<number>`(select count(*) from invitations i where i.influencer_id = ${OUTER_ID} and i.status = 'COMPLETED')`;
const lastCampaignExpr = sql<string | null>`(select max(i.updated_at) from invitations i where i.influencer_id = ${OUTER_ID} and i.status = 'COMPLETED')`;


/** Builds `expr = any(array[...]::text[])`, which works for enums and text alike. */
function anyOf(expr: SQL, values: string[]): SQL {
  return sql`${expr} = any(array[${sql.join(values.map((v) => sql`${v}`), sql`, `)}]::text[])`;
}

/** Compiles the filter AST into one SQL predicate. Unknown combinations are rejected upstream by the schema. */
export function compileFilter(node: FilterNode, ctx: { brandId: string }): SQL {
  switch (node.type) {
    case 'and':
      return sql`(${sql.join(node.children.map((c) => compileFilter(c, ctx)), sql` and `)})`;
    case 'or':
      return sql`(${sql.join(node.children.map((c) => compileFilter(c, ctx)), sql` or `)})`;
    case 'not':
      return sql`(not ${compileFilter(node.child, ctx)})`;
    case 'condition':
      return compileCondition(node, ctx);
  }
}

function compileCondition(node: Extract<FilterNode, { type: 'condition' }>, ctx: { brandId: string }): SQL {
  const def = FIELDS[node.field];
  const { op } = node;
  const numeric = (expr: SQL) => {
    const v = node.value as number;
    if (op === 'gte') return sql`${expr} >= ${v}`;
    if (op === 'lte') return sql`${expr} <= ${v}`;
    return sql`${expr} = ${v}`;
  };

  switch (node.field) {
    case 'followers':
      return numeric(followersExpr);
    case 'engagementRate':
      return numeric(engagementExpr);
    case 'age':
      return numeric(ageExpr);
    case 'ratePerCampaignNet':
      return numeric(sql`${schema.influencers.ratePerCampaignNet}`);
    case 'completedCampaigns':
      return numeric(completedExpr);
    case 'lastCampaignAt': {
      const v = node.value as string;
      return op === 'gte' ? sql`${lastCampaignExpr} >= ${v}` : sql`${lastCampaignExpr} <= ${v}`;
    }
    case 'platform': {
      const values = node.value as string[];
      return sql`exists (select 1 from influencer_accounts a where a.influencer_id = ${OUTER_ID} and ${anyOf(sql`a.platform::text`, values)})`;
    }
    case 'category': {
      const value = node.value as string;
      return sql`${schema.influencers.categories} @> ${JSON.stringify([value])}::jsonb`;
    }
    case 'contentProfile': {
      // A profile carries the formats it publishes in as a list, so "is one of these" is the honest
      // reading of both operators: eq asks for one format, in asks for any of several.
      const values = op === 'in' ? (node.value as string[]) : [node.value as string];
      return sql`${schema.influencers.contentProfile} ?| array[${sql.join(values.map((v) => sql`${v}`), sql`, `)}]::text[]`;
    }
    case 'isVerified':
      return sql`${schema.influencers.isVerified} = ${node.value as boolean}`;
    case 'workedWithBrand': {
      const expected = node.value as boolean;
      const exists = sql`exists (select 1 from invitations i join campaigns c on c.id = i.campaign_id where i.influencer_id = ${OUTER_ID} and c.brand_id = ${ctx.brandId})`;
      return expected ? exists : sql`not ${exists}`;
    }
    case 'gender':
      return op === 'in'
        ? anyOf(sql`${schema.influencers.gender}::text`, node.value as string[])
        : sql`${schema.influencers.gender}::text = ${node.value as string}`;
    case 'licenseStatus':
      return op === 'in'
        ? anyOf(sql`${schema.influencers.licenseStatus}::text`, node.value as string[])
        : sql`${schema.influencers.licenseStatus}::text = ${node.value as string}`;
    case 'countryCode':
      return op === 'in'
        ? anyOf(sql`${schema.influencers.countryCode}::text`, node.value as string[])
        : sql`${schema.influencers.countryCode}::text = ${node.value as string}`;
    case 'rateCurrency':
      return op === 'in'
        ? anyOf(sql`${schema.influencers.rateCurrency}::text`, node.value as string[])
        : sql`${schema.influencers.rateCurrency}::text = ${node.value as string}`;
    case 'city':
      return op === 'in'
        ? anyOf(sql`lower(${schema.influencers.city})`, (node.value as string[]).map((c) => c.toLowerCase()))
        : sql`lower(${schema.influencers.city}) = ${String(node.value).toLowerCase()}`;
    default:
      throw new Error(`Unsupported filter field: ${def ? node.field : 'unknown'}`);
  }
}

/** Catalog the client renders the 8 filter groups from. */
export function filterCatalog() {
  const groups = new Map<FilterGroup, { field: string; kind: FieldKind; values?: readonly string[]; label: string; ops: readonly Op[] }[]>();
  for (const [field, def] of Object.entries(FIELDS)) {
    const list = groups.get(def.group) ?? [];
    list.push({ field, kind: def.kind, values: def.values, label: def.label, ops: OPS_BY_KIND[def.kind] });
    groups.set(def.group, list);
  }
  return [...groups].map(([group, fields]) => ({ group, fields }));
}
