import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { calendarDay } from '../../common/calendar-day.js';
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
type FilterContext = { brandId: string };
type FieldCompiler = (op: Op, value: unknown, ctx: FilterContext) => SQL;

interface FieldDef {
  group: FilterGroup;
  kind: FieldKind;
  values?: readonly string[];
  label: string;
  compile: FieldCompiler;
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

function numericField(expr: SQL): FieldCompiler {
  return (op, value) => {
    const num = value as number;
    if (op === 'gte') return sql`${expr} >= ${num}`;
    if (op === 'lte') return sql`${expr} <= ${num}`;
    return sql`${expr} = ${num}`;
  };
}

function textEnumField(expr: SQL): FieldCompiler {
  return (op, value) =>
    op === 'in' ? anyOf(expr, value as string[]) : sql`${expr} = ${value as string}`;
}

function jsonArrayField(column: typeof schema.influencers.categories | typeof schema.influencers.contentProfile): FieldCompiler {
  return (op, value) => {
    const values = op === 'in' ? (value as string[]) : [value as string];
    return sql`${column} ?| array[${sql.join(values.map((v) => sql`${v}`), sql`, `)}]::text[]`;
  };
}

export const FIELDS: Record<string, FieldDef> = {
  platform: {
    group: 'platform',
    kind: 'enumArray',
    values: PLATFORMS,
    label: 'Platform',
    compile: (_op, value) =>
      sql`exists (select 1 from influencer_accounts a where a.influencer_id = ${OUTER_ID} and ${anyOf(sql`a.platform::text`, value as string[])})`,
  },
  gender: {
    group: 'demographics',
    kind: 'enum',
    values: ['MALE', 'FEMALE'],
    label: 'Gender',
    compile: textEnumField(sql`${schema.influencers.gender}::text`),
  },
  age: { group: 'demographics', kind: 'number', label: 'Age', compile: numericField(ageExpr) },
  countryCode: {
    group: 'location',
    kind: 'string',
    label: 'Country',
    compile: textEnumField(sql`${schema.influencers.countryCode}::text`),
  },
  city: {
    group: 'location',
    kind: 'string',
    label: 'City',
    compile: (op, value) =>
      op === 'in'
        ? anyOf(sql`lower(${schema.influencers.city})`, (value as string[]).map((c) => c.toLowerCase()))
        : sql`lower(${schema.influencers.city}) = ${String(value).toLowerCase()}`,
  },
  category: {
    group: 'category',
    kind: 'string',
    label: 'Content category',
    compile: jsonArrayField(schema.influencers.categories),
  },
  // The formats a profile publishes in, as the profile itself records them. A brand's discovery rail
  // filters by "content type" and had no field to filter on, so the control could not be drawn.
  contentProfile: {
    group: 'category',
    kind: 'string',
    label: 'Content format',
    compile: jsonArrayField(schema.influencers.contentProfile),
  },
  followers: { group: 'performance', kind: 'number', label: 'Followers', compile: numericField(followersExpr) },
  engagementRate: { group: 'performance', kind: 'number', label: 'Engagement rate', compile: numericField(engagementExpr) },
  ratePerCampaignNet: {
    group: 'pricing',
    kind: 'number',
    label: 'Net rate per campaign',
    compile: numericField(sql`${schema.influencers.ratePerCampaignNet}`),
  },
  rateCurrency: {
    group: 'pricing',
    kind: 'string',
    label: 'Rate currency',
    compile: textEnumField(sql`${schema.influencers.rateCurrency}::text`),
  },
  isVerified: {
    group: 'verification',
    kind: 'boolean',
    label: 'Verified',
    compile: (_op, value) => sql`${schema.influencers.isVerified} = ${value as boolean}`,
  },
  licenseStatus: {
    group: 'verification',
    kind: 'enum',
    values: LICENSE_STATUSES,
    label: 'License status',
    compile: textEnumField(sql`${schema.influencers.licenseStatus}::text`),
  },
  completedCampaigns: {
    group: 'campaignInformation',
    kind: 'number',
    label: 'Completed campaigns',
    compile: numericField(completedExpr),
  },
  lastCampaignAt: {
    group: 'campaignInformation',
    kind: 'date',
    label: 'Last campaign date',
    compile: (op, value) => {
      const dateStr = value as string;
      return op === 'gte' ? sql`${lastCampaignExpr} >= ${dateStr}` : sql`${lastCampaignExpr} <= ${dateStr}`;
    },
  },
  workedWithBrand: {
    group: 'campaignInformation',
    kind: 'boolean',
    label: 'Worked with this brand',
    compile: (_op, value, ctx) => {
      const exists = sql`exists (select 1 from invitations i join campaigns c on c.id = i.campaign_id where i.influencer_id = ${OUTER_ID} and c.brand_id = ${ctx.brandId})`;
      return value ? exists : sql`not ${exists}`;
    },
  },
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
          return check(z.string().datetime().or(calendarDay));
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
/**
 * The platforms a filter has narrowed to, when it narrows to a set at one `and` level.
 *
 * The band a card shows depends on which platform's followers are being read, so the list has to know which
 * platform the view is filtered by. A platform condition under an `or` or a `not` does not name a set of
 * platforms a person is looking at - it names a condition - so this answers nothing for those and the caller
 * falls back to her largest channel.
 */
export function selectedPlatforms(node: FilterNode | undefined): string[] {
  if (!node) return [];
  const found = new Set<string>();
  const walk = (current: FilterNode): void => {
    if (current.type === 'condition') {
      if (current.field !== 'platform') return;
      const value = current.value;
      if (Array.isArray(value)) for (const entry of value) found.add(String(entry));
      else if (value !== null && value !== undefined) found.add(String(value));
      return;
    }
    if (current.type === 'not') return;
    for (const child of current.children) walk(child);
  };
  if (!platformOnlyUnderAnd(node)) return [];
  walk(node);
  return [...found];
}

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

/** Compiles the filter AST into one SQL predicate. Unknown combinations are rejected upstream by the schema. */
/**
 * One platform's own bracket: a follower range and a content type, inside that platform.
 *
 * The frame filters inside a platform, so a brand looking for TikTok creators in one bracket and Instagram
 * creators in another is one question, not two. Both halves of the answer live on the account row - the
 * followers and the `formats` list ("the shapes this account publishes", per account rather than per person) -
 * so one entry is one EXISTS over the same row and nothing has to be added to the schema.
 */
export const platformFilterSchema = z
  .object({
    platform: z.enum(PLATFORMS),
    minFollowers: z.number().int().min(0).optional(),
    maxFollowers: z.number().int().min(0).optional(),
    /** The shapes this account publishes, matched against its own list. Omitted means any shape. */
    formats: z.array(z.string().min(1)).optional(),
  })
  .refine(
    (entry) => entry.minFollowers === undefined || entry.maxFollowers === undefined || entry.maxFollowers >= entry.minFollowers,
    'maxFollowers must not be below minFollowers',
  );

export type PlatformFilter = z.infer<typeof platformFilterSchema>;

/**
 * The per-platform brackets as one predicate, or nothing when none were asked for.
 *
 * Entries are joined with AND, not OR: a brand that names TikTok and Instagram is asking for creators who are
 * in the TikTok bracket *and* in the Instagram bracket, which is what "she has both channels and each fits what
 * I want there" means. An OR would return everyone who fits either, and the list would be twice the size of the
 * brief.
 *
 * `except` lifts one platform out, which is what the rail's per-platform counts need: the count for a platform
 * answers "how many if I chose this one", so its own bracket is the thing being chosen rather than applied.
 */
export function compilePlatformFilters(filters: readonly PlatformFilter[] | undefined, except?: string): SQL | undefined {
  const entries = (filters ?? []).filter((entry) => entry.platform !== except);
  if (entries.length === 0) return undefined;
  const parts = entries.map((entry) => {
    const conditions: SQL[] = [
      sql`a.influencer_id = ${OUTER_ID}`,
      sql`a.status = 'VERIFIED'`,
      sql`a.platform::text = ${entry.platform}`,
    ];
    if (entry.minFollowers !== undefined) conditions.push(sql`a.followers >= ${entry.minFollowers}`);
    if (entry.maxFollowers !== undefined) conditions.push(sql`a.followers <= ${entry.maxFollowers}`);
    if (entry.formats && entry.formats.length > 0) {
      conditions.push(sql`a.formats ?| array[${sql.join(entry.formats.map((f) => sql`${f}`), sql`, `)}]::text[]`);
    }
    return sql`exists (select 1 from influencer_accounts a where ${sql.join(conditions, sql` and `)})`;
  });
  return sql`(${sql.join(parts, sql` and `)})`;
}

export function compileFilter(node: FilterNode, ctx: FilterContext): SQL {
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

function compileCondition(node: Extract<FilterNode, { type: 'condition' }>, ctx: FilterContext): SQL {
  const def = FIELDS[node.field];
  if (!def) throw new Error(`Unsupported filter field: ${node.field}`);
  return def.compile(node.op, node.value, ctx);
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
