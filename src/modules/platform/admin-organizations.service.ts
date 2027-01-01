import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { asc, eq, inArray, sql } from 'drizzle-orm';
import { isoInstant, withInstants } from '../../common/instant.js';
import { DB, schema, type Db } from '../../db/db.js';
import { DEFAULT_BRANCH_NAME } from '../brands/brands.service.js';
import { loadBranchWorkingHours } from '../brands/visit-windows.js';
import { ProviderRegistryService } from '../social/providers/provider-registry.service.js';
import { recordAudit } from './audit.service.js';

const rows = <T>(result: unknown): T[] => (((result as { rows?: T[] }).rows ?? result) as T[]);

export const ORGANIZATION_EXPORT_COLUMNS = [
  { key: 'id', header: 'المعرّف' },
  { key: 'name', header: 'اسم المؤسسة' },
  { key: 'sector', header: 'القطاع' },
  { key: 'country', header: 'الدولة' },
  { key: 'city', header: 'المدينة' },
  { key: 'brandCount', header: 'عدد العلامات' },
  { key: 'branchCount', header: 'الفروع' },
  { key: 'teamCount', header: 'أعضاء الفريق' },
  { key: 'createdAt', header: 'تاريخ التسجيل' },
] as const;

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = value instanceof Date ? value.toISOString() : typeof value === 'object' ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

@Injectable()
export class AdminOrganizationsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly providers: ProviderRegistryService,
  ) {}

  private organizationWhere(query: { q?: string; countryCode?: string; industry?: string; isActive?: string }) {
    const search = query.q?.trim() ? `%${query.q.trim()}%` : null;
    const country = query.countryCode?.trim().toUpperCase() || null;
    const industry = query.industry?.trim() || null;
    // Absent means both states, which is exactly what the list answered before the filter existed: an
    // operator opening the screen must not find their suspended clients missing.
    const active = query.isActive === 'true' ? true : query.isActive === 'false' ? false : null;
    return sql`where (${active}::boolean is null or o.is_active = ${active}::boolean)
      and (${search}::text is null
        or o.name ilike ${search}::text
        or exists (select 1 from brands sb where sb.organization_id = o.id and sb.name ilike ${search}::text))
      and (${country}::text is null
        or exists (select 1 from branches fbr join brands fb on fb.id = fbr.brand_id
          where fb.organization_id = o.id and fbr.country_code = ${country}::text))
      and (${industry}::text is null
        or exists (select 1 from brands ib where ib.organization_id = o.id and ib.industry = ${industry}::text))`;
  }

  async organizations(query: { page: number; pageSize: number; q?: string; countryCode?: string; industry?: string; isActive?: string }) {
    const where = this.organizationWhere(query);
    const [{ total }] = rows<{ total: number }>(
      await this.db.execute(sql`select count(*)::int as total from organizations o ${where}`),
    );
    const items = rows(
      await this.db.execute(sql`
        select o.id, o.name, o.created_at as "createdAt", o.is_active as "isActive",
          -- The row has to carry the two answers the list can already be filtered by. The column on the console
          -- is الدولة والنشاط, and it is how a person tells a Cairo restaurant group from a Saudi holding: the
          -- filters existed, so the values were reachable, and a row that cannot show what it can be filtered
          -- by is a column the console cannot draw. Aggregated exactly as the CSV export does, so the screen
          -- and the downloaded file agree rather than drifting apart.
          coalesce((select string_agg(distinct br.country_code, ' · ') from branches br
            join brands b on b.id = br.brand_id where b.organization_id = o.id), '') as country,
          coalesce((select string_agg(distinct b.industry, ' · ') from brands b
            where b.organization_id = o.id and b.industry is not null), '') as industry,
          (select count(*)::int from brands b where b.organization_id = o.id) as "brandCount",
          (select count(*)::int from branches br join brands b on b.id = br.brand_id where b.organization_id = o.id) as "branchCount"
        from organizations o
        ${where}
        order by o.created_at desc, o.id
        limit ${query.pageSize} offset ${(query.page - 1) * query.pageSize}
      `),
    );
    return {
      items: items.map((row) => withInstants(row as Record<string, unknown>, ['createdAt'])),
      page: query.page,
      pageSize: query.pageSize,
      total,
    };
  }

  async organizationsCsv(query: { q?: string; countryCode?: string; industry?: string; isActive?: string }) {
    const where = this.organizationWhere(query);
    const list = rows<Record<string, unknown>>(
      await this.db.execute(sql`
        select o.id, o.name,
          coalesce((select string_agg(distinct b.industry, ' · ') from brands b
            where b.organization_id = o.id and b.industry is not null), '') as sector,
          coalesce((select string_agg(distinct br.country_code, ' · ') from branches br join brands b on b.id = br.brand_id
            where b.organization_id = o.id), '') as country,
          coalesce((select string_agg(distinct br.city, ' · ') from branches br join brands b on b.id = br.brand_id
            where b.organization_id = o.id and br.city is not null), '') as city,
          (select count(*)::int from brands b where b.organization_id = o.id) as "brandCount",
          (select count(*)::int from branches br join brands b on b.id = br.brand_id where b.organization_id = o.id) as "branchCount",
          ((select count(*)::int from brand_members m join brands b on b.id = m.brand_id
            where b.organization_id = o.id and m.user_id <> o.owner_user_id) + 1) as "teamCount",
          to_char(o.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "createdAt"
        from organizations o
        ${where}
        order by o.created_at desc, o.id
      `),
    );
    const header = ORGANIZATION_EXPORT_COLUMNS.map((column) => csvCell(column.header)).join(',');
    const lines = list.map((row) =>
      ORGANIZATION_EXPORT_COLUMNS.map((column) => csvCell(row[column.key])).join(','),
    );
    return { csv: '\uFEFF' + [header, ...lines].join('\r\n') + '\r\n', count: list.length };
  }

  async brands(query: { page: number; pageSize: number; organizationId?: string; industry?: string }) {
    const org = query.organizationId ?? null;
    const industry = query.industry ?? null;
    const [{ total }] = rows<{ total: number }>(
      await this.db.execute(sql`
        select count(*)::int as total from brands b
        where (${org}::uuid is null or b.organization_id = ${org}::uuid)
          and (${industry}::text is null or b.industry = ${industry})
      `),
    );
    const items = rows(
      await this.db.execute(sql`
        select b.id, b.name, b.industry, o.name as "organizationName", o.id as "organizationId",
          (select count(*)::int from branches br where br.brand_id = b.id) as "branchCount",
          (select count(*)::int from campaigns c where c.brand_id = b.id) as "campaignCount",
          -- The two words the console's column carries, each true to what it says. A campaign that is live is
          -- نشطة; one that will not move again is منتهية, and that includes a canceled one because finished
          -- means over rather than went well. A draft is neither, and the column deliberately does not pretend
          -- one of its words covers it: the row's campaigns link (the organization filter on the campaign list)
          -- is how a person sees the drafts. The counts therefore do not add up to campaignCount, on purpose.
          (select count(*)::int from campaigns c where c.brand_id = b.id and c.status in ('ACTIVE', 'PAUSED')) as "activeCampaignCount",
          (select count(*)::int from campaigns c where c.brand_id = b.id and c.status in ('COMPLETED', 'CANCELED')) as "finishedCampaignCount",
          (select coalesce(json_agg(distinct br.currency), '[]'::json) from branches br where br.brand_id = b.id) as currencies
        from brands b join organizations o on o.id = b.organization_id
        where (${org}::uuid is null or b.organization_id = ${org}::uuid)
          and (${industry}::text is null or b.industry = ${industry})
        order by b.created_at desc, b.id
        limit ${query.pageSize} offset ${(query.page - 1) * query.pageSize}
      `),
    );
    return { items, page: query.page, pageSize: query.pageSize, total };
  }

  async brand(id: string) {
    const [row] = rows<Record<string, unknown>>(
      await this.db.execute(sql`
        select b.id, b.name, b.industry, b.social_handle as "socialHandle", b.created_at as "createdAt",
          o.id as "organizationId", o.name as "organizationName",
          (select count(*)::int from branches br where br.brand_id = b.id) as "branchCount",
          (select count(*)::int from campaigns c where c.brand_id = b.id) as "campaignCount",
          (select coalesce(json_agg(distinct br.currency), '[]'::json) from branches br where br.brand_id = b.id) as currencies
        from brands b join organizations o on o.id = b.organization_id
        where b.id = ${id}::uuid
      `),
    );
    if (!row) throw new NotFoundException('Brand not found');
    return withInstants(row, ['createdAt']);
  }

  async organization(id: string) {
    const [org] = rows<Record<string, unknown>>(
      await this.db.execute(sql`
        select o.id, o.name, o.created_at as "createdAt", o.is_active as "isActive",
          o.commercial_register as "commercialRegister",
          -- The organisation's own contact and identity, printed at the top of its page. Null when nobody has
          -- filled them in: an organisation with no branches has no country to borrow from its branches, and a
          -- city guessed from one would be a fact about a branch shown as a fact about the organisation.
          o.phone, o.tax_number as "taxNumber", o.country_code as "countryCode", o.city,
          o.about, o.website, o.is_verified as "isVerified",
          o.verified_at as "verifiedAt", verifier.full_name as "verifiedByName",
          o.payment_commitment_pct as "paymentCommitmentPct",
          coalesce((
            select json_agg(json_build_object('platform', a.platform, 'handle', a.handle) order by a.platform, a.handle)
            from organization_accounts a where a.organization_id = o.id
          ), '[]'::json) as "accounts",
          u.id as "ownerId", u.full_name as "ownerName", u.email as "ownerEmail",
          am.id as "managerId", am.full_name as "managerName", am.email as "managerEmail",
          (select count(*)::int from brands b where b.organization_id = o.id) as "brandCount",
          (select count(*)::int from branches br join brands b on b.id = br.brand_id where b.organization_id = o.id) as "branchCount",
          (select count(*)::int from campaigns c join brands b on b.id = c.brand_id where b.organization_id = o.id) as "campaignCount",
          coalesce((
            select json_agg(json_build_object('currency', t.currency, 'amount', t.amount, 'paid', t.paid)
              order by t.currency)
            from (
              select s.currency as currency, sum(s.amount)::int as amount, sum(s.paid_amount)::int as paid
              from settlements s join brands b on b.id = s.brand_id
              where b.organization_id = o.id and s.status <> 'VOID'
              group by s.currency
            ) t
          ), '[]'::json) as "spend",
          (
            select json_build_object(
              'campaigns', count(*)::int,
              'beforeAvg', round(avg(before.followers))::int,
              'afterAvg', round(avg(after.followers))::int,
              'deltaAvg', round(avg(after.followers - before.followers))::int
            )
            from brand_snapshots before
            join brand_snapshots after
              on after.campaign_id = before.campaign_id and after.kind = 'AFTER'
              -- Like for like, or not at all: two totals are comparable only when the same accounts answered
              -- both. A platform that became readable between the two would otherwise read as growth.
              and after.account_ids = before.account_ids
            join campaigns c on c.id = before.campaign_id
            join brands b on b.id = c.brand_id
            where before.kind = 'BEFORE' and b.organization_id = o.id
              and before.followers is not null and after.followers is not null
            having count(*) > 0
          ) as "growth"
        from organizations o
        join users u on u.id = o.owner_user_id
        left join users am on am.id = o.account_manager_user_id
        left join users verifier on verifier.id = o.verified_by_user_id
        where o.id = ${id}::uuid
      `),
    );
    if (!org) throw new NotFoundException('Organization not found');
    return {
      id: org.id,
      name: org.name,
      isActive: org.isActive as boolean,
      createdAt: isoInstant(org.createdAt) as string,
      owner: { id: org.ownerId, name: org.ownerName, email: org.ownerEmail },
      brandCount: org.brandCount,
      branchCount: org.branchCount,
      campaignCount: org.campaignCount,
      commercialRegister: (org.commercialRegister as string | null) ?? null,
      phone: (org.phone as string | null) ?? null,
      taxNumber: (org.taxNumber as string | null) ?? null,
      countryCode: (org.countryCode as string | null) ?? null,
      city: (org.city as string | null) ?? null,
      // The tile at the top of the page and the list behind it, in the same call: a count with no list is a
      // number an operator cannot act on, and a second request would let the two disagree.
      team: await this.team(id),
      about: (org.about as string | null) ?? null,
      website: (org.website as string | null) ?? null,
      accounts: (org.accounts as { platform: string; handle: string }[] | null) ?? [],
      verified: {
        isVerified: Boolean(org.isVerified),
        at: (isoInstant(org.verifiedAt) as string | null) ?? null,
        by: (org.verifiedByName as string | null) ?? null,
      },
      paymentCommitmentPct: (org.paymentCommitmentPct as number | null) ?? null,
      accountManager:
        org.managerId === null || org.managerId === undefined
          ? null
          : { id: org.managerId, name: org.managerName, email: org.managerEmail },
      totalSpend: (org.spend as { currency: string; amount: number; paid: number }[]) ?? [],
      brandGrowth: (org.growth as { campaigns: number; beforeAvg: number; afterAvg: number; deltaAvg: number } | null) ?? null,
      brandGrowthState: await this.brandGrowthState(
        id,
        ((org.accounts as { platform: string; handle: string }[] | null) ?? []).map((account) => account.platform),
        org.growth !== null && org.growth !== undefined,
      ),
      // The inputs the performance block prints, beside the detail rather than in a second call.
      performance: await this.performance(id),
    };
  }

  /**
   * The people under an organisation: the count the page's first tile prints, and the list behind it.
   *
   * Who counts as one of an organisation's users is a membership row on one of its brands, plus its owner.
   * The owner is included even with no membership row, because an organisation with no brands yet still has
   * the person who registered it, and a tile that reads zero beside an owner's name is a wrong count rather
   * than an empty one. The account manager is deliberately not here: that is our staff looking after the
   * client, not a user of the client's organisation, and counting them would inflate the client's own number.
   *
   * The three roles are the membership's, not the account's, and a person in two brands of one organisation is
   * one user with the highest role they hold: ORG_OWNER over BRAND_MANAGER over marketing or finance over branch
   * staff. That is what the
   * frame's «مدراء • أعضاء» counts, and a person listed twice would make the tile disagree with its own list.
   *
   * `lastActiveAt` is the last moment this person proved who they are - a login code they consumed, or a
   * session issued to them. There is no sign-in column to read, and a rotated session refreshes the newest
   * row, so the honest name is "last active" rather than "last signed in". Null means no session and no code
   * has ever been recorded for them, which is different from an old date and is answered as null.
   */
  async team(organizationId: string) {
    const people = rows<{
      id: string;
      fullName: string;
      email: string;
      // The two newer roles are brand-level, like a manager: they rank above branch staff, so the console's
      // «مدراء • أعضاء» split does not file a marketing person under members.
      role: 'ORG_OWNER' | 'BRAND_MANAGER' | 'MARKETING_MANAGER' | 'FINANCE_MANAGER' | 'BRANCH_STAFF';
      isActive: boolean;
      lastActiveAt: unknown;
      brands: string[] | null;
      permissions: string[] | null;
    }>(
      await this.db.execute(sql`
        with org_members as (
          select m.user_id as user_id, m.role::text as role
          from brand_members m
          join brands b on b.id = m.brand_id
          where b.organization_id = ${organizationId}::uuid
          union all
          select o.owner_user_id, 'ORG_OWNER'
          from organizations o
          where o.id = ${organizationId}::uuid
        )
        select u.id, u.full_name as "fullName", u.email, u.is_active as "isActive", u.permissions,
          case
            when bool_or(om.role = 'ORG_OWNER') then 'ORG_OWNER'
            when bool_or(om.role = 'BRAND_MANAGER') then 'BRAND_MANAGER'
            when bool_or(om.role = 'MARKETING_MANAGER') then 'MARKETING_MANAGER'
            when bool_or(om.role = 'FINANCE_MANAGER') then 'FINANCE_MANAGER'
            else 'BRANCH_STAFF'
          end as role,
          (select max(seen.at) from (
            select max(rt.created_at) as at from refresh_tokens rt where rt.user_id = u.id
            union all
            select max(lc.consumed_at) as at from login_codes lc where lc.user_id = u.id
          ) seen) as "lastActiveAt",
          coalesce((
            select json_agg(named.name order by named.name)
            from (
              select distinct b2.name as name
              from brand_members m2
              join brands b2 on b2.id = m2.brand_id
              where m2.user_id = u.id and b2.organization_id = ${organizationId}::uuid
            ) named
          ), '[]'::json) as "brands"
        from org_members om
        join users u on u.id = om.user_id
        group by u.id, u.full_name, u.email, u.is_active, u.permissions
        order by u.full_name, u.id
      `),
    );
    const managers = people.filter((person) => person.role !== 'BRANCH_STAFF').length;
    return {
      total: people.length,
      managers,
      members: people.length - managers,
      users: people.map((person) => ({
        id: person.id,
        name: person.fullName,
        email: person.email,
        role: person.role,
        isActive: person.isActive,
        lastActiveAt: (isoInstant(person.lastActiveAt) as string | null) ?? null,
        brands: person.brands ?? [],
        // Straight from the row. Not filled from the role, and not defaulted away when it is empty: an owner holding
        // nothing is the finding this field exists for.
        permissions: person.permissions ?? [],
      })),
    };
  }

  /**
   * Why the growth block is empty, as one of three facts an admin can act on.
   *
   * The three are different jobs for whoever reads them, which is the whole reason this is an enumeration rather
   * than a sentence: no provider registered is configuration and nothing is wrong with the data; a provider
   * registered with no reading yet is time, and the block fills itself when the first campaign closes; a provider
   * that answered short or failed is a defect, and someone should look at it. An empty block that cannot tell
   * them apart sends an admin to the wrong place - and a screen that guesses which one it is would be inventing
   * the very thing this exists to stop.
   *
   * Nothing is returned when growth is present: a reason for a block that has a number is noise.
   */
  private async brandGrowthState(
    organizationId: string,
    platforms: string[],
    hasGrowth: boolean,
  ): Promise<'NO_PROVIDER' | 'NO_READ_YET' | 'AWAITING_PAIR' | 'COVERAGE_CHANGED' | 'REFUSED' | null> {
    if (hasGrowth) return null;
    const readable = platforms.some((platform) => this.providers.providersFor(platform, 'PROFILE').length > 0);
    if (!readable) return 'NO_PROVIDER';

    const rows = await this.db
      .select({
        campaignId: schema.brandSnapshots.campaignId,
        kind: schema.brandSnapshots.kind,
        followers: schema.brandSnapshots.followers,
        accountIds: schema.brandSnapshots.accountIds,
      })
      .from(schema.brandSnapshots)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.brandSnapshots.campaignId))
      .innerJoin(schema.brands, eq(schema.brands.id, schema.campaigns.brandId))
      .where(eq(schema.brands.organizationId, organizationId));
    if (!rows.length) return 'NO_READ_YET';

    const byCampaign = new Map<string, { before?: (typeof rows)[number]; after?: (typeof rows)[number] }>();
    for (const row of rows) {
      const pair = byCampaign.get(row.campaignId) ?? {};
      if (row.kind === 'BEFORE') pair.before = row;
      if (row.kind === 'AFTER') pair.after = row;
      byCampaign.set(row.campaignId, pair);
    }

    let awaitingPair = 0;
    let coverageChanged = 0;
    let refused = 0;
    for (const pair of byCampaign.values()) {
      // An ACTIVE campaign has its BEFORE and no AFTER yet. That is a comparison that has not happened, not a
      // failure, and it is the ordinary state of every campaign that is running.
      if (pair.before && !pair.after) {
        awaitingPair += 1;
        continue;
      }
      if (!pair.before || !pair.after) {
        refused += 1;
        continue;
      }
      // An AFTER with no BEFORE is a defect: something closed without its starting point being captured.
      const sets = (pair.before.accountIds ?? null) && (pair.after.accountIds ?? null)
        ? [...pair.before.accountIds!].sort().join(',') === [...pair.after.accountIds!].sort().join(',')
        : false;
      // Two totals over different accounts - or over accounts nobody recorded - are not a growth figure.
      if (!sets) {
        coverageChanged += 1;
        continue;
      }
      if (pair.before.followers === null || pair.after.followers === null) refused += 1;
      else refused += 1; // comparable and yet no growth: the read and this disagree, which is a defect to see.
    }
    // A defect outranks a mismatch, and a mismatch outranks a campaign that is simply still running.
    if (refused > 0) return 'REFUSED';
    if (coverageChanged > 0) return 'COVERAGE_CHANGED';
    if (awaitingPair > 0) return 'AWAITING_PAIR';
    return 'NO_READ_YET';
  }

  /**
   * What an organisation has actually done, as inputs a screen can print.
   *
   * The frame draws a performance block, and the honest thing to hand it is the counts behind any figure rather than a
   * composite score: a single number out of these would be a weighting nobody has chosen, and a weighting invented
   * here would be a product decision arriving as an implementation detail.
   *
   * So the read answers the counts, and the two rates that need no weighting - how many invitations were accepted,
   * and how many campaigns finished - each `null` when its denominator is zero. `null` is the answer there, not a
   * zero: "no campaign has ended yet" is not "none of them finished".
   */
  async performance(id: string) {
    const [row] = rows<{ campaigns: Record<string, number>; invitations: Record<string, number> }>(
      await this.db.execute(sql`
        select
          json_build_object(
            'total', count(*),
            'active', count(*) filter (where c.status in ('ACTIVE', 'PAUSED')),
            'completed', count(*) filter (where c.status = 'COMPLETED'),
            'cancelled', count(*) filter (where c.status = 'CANCELED')
          ) as campaigns,
          (
            select json_build_object(
              'sent', count(*),
              'accepted', count(*) filter (where i.status in ('ACCEPTED', 'COMPLETED')),
              'declined', count(*) filter (where i.status = 'DECLINED'),
              'expired', count(*) filter (where i.status = 'EXPIRED')
            )
            from invitations i
            join campaigns ic on ic.id = i.campaign_id
            join brands ib on ib.id = ic.brand_id
            where ib.organization_id = ${id}::uuid
          ) as invitations
        from campaigns c
        join brands b on b.id = c.brand_id
        where b.organization_id = ${id}::uuid
      `),
    );
    const campaigns = {
      total: Number(row?.campaigns?.total ?? 0),
      active: Number(row?.campaigns?.active ?? 0),
      completed: Number(row?.campaigns?.completed ?? 0),
      cancelled: Number(row?.campaigns?.cancelled ?? 0),
    };
    const invitations = {
      sent: Number(row?.invitations?.sent ?? 0),
      accepted: Number(row?.invitations?.accepted ?? 0),
      declined: Number(row?.invitations?.declined ?? 0),
      expired: Number(row?.invitations?.expired ?? 0),
    };
    const decided = campaigns.completed + campaigns.cancelled;
    return {
      campaigns,
      invitations,
      // Two rates, and nothing else: a weighted score would be a decision, not a read.
      acceptanceRate: invitations.sent === 0 ? null : Math.round((invitations.accepted / invitations.sent) * 1000) / 1000,
      completionRate: decided === 0 ? null : Math.round((campaigns.completed / decided) * 1000) / 1000,
    };
  }

  async branch(id: string) {
    const [row] = await this.db.execute(sql`
      select br.id, br.name, br.country_code as "countryCode", br.city, br.address, br.phone,
        br.latitude, br.longitude, br.currency, br.is_default as "isDefault", br.is_active as "isActive",
        br.created_at as "createdAt", br.updated_at as "updatedAt",
        b.id as "brandId", b.name as "brandName", o.id as "organizationId", o.name as "organizationName"
      from branches br
      join brands b on b.id = br.brand_id
      join organizations o on o.id = b.organization_id
      where br.id = ${id}::uuid
    `).then((r) => rows<Record<string, unknown>>(r));
    if (!row) throw new NotFoundException('Branch not found');
    return withInstants(row, ['createdAt', 'updatedAt']);
  }

  async branchWorkingHours(id: string) {
    await this.assertBranch(id);
    return loadBranchWorkingHours(this.db, id);
  }

  async branchVisitWindows(id: string) {
    await this.assertBranch(id);
    return this.db
      .select({
        id: schema.visitWindows.id,
        branchId: schema.visitWindows.branchId,
        dayOfWeek: schema.visitWindows.dayOfWeek,
        startsAt: schema.visitWindows.startsAt,
        endsAt: schema.visitWindows.endsAt,
        maxVisitors: schema.visitWindows.maxVisitors,
      })
      .from(schema.visitWindows)
      .where(eq(schema.visitWindows.branchId, id))
      .orderBy(asc(schema.visitWindows.dayOfWeek), asc(schema.visitWindows.startsAt));
  }

  private async assertBranch(id: string) {
    const [row] = await this.db.select({ id: schema.branches.id }).from(schema.branches).where(eq(schema.branches.id, id));
    if (!row) throw new NotFoundException('Branch not found');
  }

  async branches(query: { page: number; pageSize: number; organizationId?: string }) {
    const org = query.organizationId ?? null;
    const [{ total }] = rows<{ total: number }>(
      await this.db.execute(sql`
        select count(*)::int as total
        from branches br join brands b on b.id = br.brand_id
        where (${org}::uuid is null or b.organization_id = ${org}::uuid)
      `),
    );
    const items = rows<Record<string, unknown>>(
      await this.db.execute(sql`
        select br.id, br.name, br.country_code as "countryCode", br.city, br.address, br.phone, br.currency,
          br.is_default as "isDefault", br.is_active as "isActive",
          br.brand_id as "brandId", b.name as "brandName", o.name as "organizationName"
        from branches br join brands b on b.id = br.brand_id join organizations o on o.id = b.organization_id
        where (${org}::uuid is null or b.organization_id = ${org}::uuid)
        order by o.name, b.name, br.name, br.id
        limit ${query.pageSize} offset ${(query.page - 1) * query.pageSize}
      `),
    );
    // The frame's branch block prints the address and two sets of hours - public opening hours and the hours
    // an influencer may visit - and the row carried neither. They come in one query for the whole page rather
    // than one per branch: a page of twenty branches would otherwise be twenty round trips to draw one block.
    const hoursByBranch = await this.hoursFor(items.map((item) => String(item.id)));
    return {
      items: items.map((item) => ({
        ...item,
        openingHours: hoursByBranch.get(String(item.id))?.opening ?? [],
        visitHours: hoursByBranch.get(String(item.id))?.visit ?? [],
      })),
      page: query.page,
      pageSize: query.pageSize,
      total,
    };
  }

  /**
   * The two kinds of hours for a set of branches, grouped by branch and kind.
   *
   * A branch with no hours row for a day has nothing to print for that day, and that is left as an absent
   * entry rather than a made-up closed day: a shut branch and a branch nobody has filled in are two different
   * facts, and the screen says which one it is looking at.
   */
  private async hoursFor(branchIds: string[]) {
    const byBranch = new Map<string, { opening: unknown[]; visit: unknown[] }>();
    if (branchIds.length === 0) return byBranch;
    const hours = await this.db
      .select({
        branchId: schema.branchWorkingHours.branchId,
        kind: schema.branchWorkingHours.kind,
        dayOfWeek: schema.branchWorkingHours.dayOfWeek,
        isClosed: schema.branchWorkingHours.isClosed,
        opensAt: schema.branchWorkingHours.opensAt,
        closesAt: schema.branchWorkingHours.closesAt,
      })
      .from(schema.branchWorkingHours)
      .where(inArray(schema.branchWorkingHours.branchId, branchIds))
      .orderBy(asc(schema.branchWorkingHours.dayOfWeek));
    for (const row of hours) {
      const entry = byBranch.get(row.branchId) ?? { opening: [], visit: [] };
      const target = row.kind === 'VISIT' ? entry.visit : entry.opening;
      // Postgres writes a time as HH:MM:SS; a block that prints hours prints minutes, and seconds on a
      // screen read by a person are noise the contract should not carry.
      const clock = (value: string | null) => (value === null ? null : value.slice(0, 5));
      target.push({
        dayOfWeek: row.dayOfWeek,
        isClosed: row.isClosed,
        opensAt: clock(row.opensAt),
        closesAt: clock(row.closesAt),
      });
      byBranch.set(row.branchId, entry);
    }
    return byBranch;
  }

  async updateOrganization(
    id: string,
    patch: {
      isActive?: boolean;
      commercialRegister?: string | null;
      accountManagerUserId?: string | null;
      about?: string | null;
      website?: string | null;
      phone?: string | null;
      taxNumber?: string | null;
      countryCode?: string | null;
      city?: string | null;
      accounts?: { platform: string; handle: string }[];
      verified?: boolean;
    },
    actorUserId?: string,
  ) {
    if (patch.isActive === true) await this.restoreOrganization(id, actorUserId);
    else if (patch.isActive === false) await this.suspendOrganization(id, actorUserId);

    const fields: string[] = [];
    const snapshot = sql`
      select commercial_register as "commercialRegister", account_manager_user_id as "accountManagerUserId",
        about, website, phone, tax_number as "taxNumber", country_code as "countryCode", city,
        is_verified as "isVerified", payment_commitment_pct as "paymentCommitmentPct",
        (select coalesce(json_agg(json_build_object('platform', a.platform, 'handle', a.handle) order by a.platform, a.handle), '[]'::json)
           from organization_accounts a where a.organization_id = o.id) as accounts
      from organizations o where o.id = ${id}::uuid
    `;
    const before = rows<Record<string, unknown>>(await this.db.execute(snapshot))[0];
    if (!before) throw new NotFoundException('Organization not found');

    for (const key of ['about', 'website'] as const) {
      if (patch[key] === undefined) continue;
      const value = patch[key] === null || patch[key] === '' ? null : patch[key];
      await this.db.execute(sql`update organizations set ${sql.raw(`"${key}"`)} = ${value} where id = ${id}::uuid`);
      fields.push(key);
    }

    if (patch.verified !== undefined) {
      if (patch.verified) {
        await this.db.execute(sql`
          update organizations set is_verified = true, verified_at = now(), verified_by_user_id = ${actorUserId ?? null}::uuid
          where id = ${id}::uuid
        `);
      } else {
        await this.db.execute(sql`
          update organizations set is_verified = false, verified_at = null, verified_by_user_id = null
          where id = ${id}::uuid
        `);
      }
      fields.push('verified');
    }

    if (patch.accounts !== undefined) {
      await this.db.execute(sql`delete from organization_accounts where organization_id = ${id}::uuid`);
      for (const account of patch.accounts) {
        await this.db.execute(sql`
          insert into organization_accounts (organization_id, platform, handle)
          values (${id}::uuid, ${account.platform}::"platform_key", ${account.handle})
          on conflict do nothing
        `);
      }
      fields.push('accounts');
    }

    if (patch.commercialRegister !== undefined) {
      const value = patch.commercialRegister === null || patch.commercialRegister === '' ? null : patch.commercialRegister;
      await this.db.execute(sql`update organizations set commercial_register = ${value} where id = ${id}::uuid`);
      fields.push('commercialRegister');
    }
    // The four the page prints at the top. An empty string clears them rather than storing a blank, because a
    // blank and a null are the same absence and only one of them can be told apart from a value.
    for (const key of ['phone', 'taxNumber', 'city'] as const) {
      if (patch[key] === undefined) continue;
      const value = patch[key] === null || patch[key] === '' ? null : patch[key];
      const column = key === 'taxNumber' ? 'tax_number' : key;
      await this.db.execute(sql`update organizations set ${sql.raw(`"${column}"`)} = ${value} where id = ${id}::uuid`);
      fields.push(key);
    }
    if (patch.countryCode !== undefined) {
      // The organisation's country is the same list as a branch's, so a code the list does not carry is refused
      // here rather than stored and left to fail later against the reference.
      const value = patch.countryCode === null || patch.countryCode === '' ? null : patch.countryCode.trim().toUpperCase();
      if (value !== null) {
        const [country] = rows<{ code: string }>(
          await this.db.execute(sql`select code from countries where code = ${value}`),
        );
        if (!country) throw new BadRequestException('The country is not one this platform carries');
      }
      await this.db.execute(sql`update organizations set country_code = ${value} where id = ${id}::uuid`);
      fields.push('countryCode');
    }
    if (patch.accountManagerUserId !== undefined) {
      if (patch.accountManagerUserId !== null) {
        const [manager] = rows<{ id: string }>(
          await this.db.execute(sql`select id from users where id = ${patch.accountManagerUserId}::uuid`),
        );
        if (!manager) throw new BadRequestException('The account manager is not a known account');
      }
      await this.db.execute(sql`update organizations set account_manager_user_id = ${patch.accountManagerUserId} where id = ${id}::uuid`);
      fields.push('accountManagerUserId');
    }

    if (fields.length > 0) {
      const after = rows<Record<string, unknown>>(await this.db.execute(snapshot))[0];
      await recordAudit(this.db, {
        scope: 'PLATFORM',
        actorUserId: actorUserId ?? null,
        actorKind: actorUserId ? 'USER' : 'SYSTEM',
        action: 'ORGANIZATION_UPDATED',
        subjectKind: 'ORGANIZATION',
        subjectId: id,
        from: before,
        to: after,
        metadata: { fields },
      });
    }
    return this.organization(id);
  }

  async createOrganizationBrand(
    organizationId: string,
    input: { name: string; countryCode: string },
    actorUserId: string,
  ) {
    const [org] = await this.db
      .select({ id: schema.organizations.id, ownerUserId: schema.organizations.ownerUserId })
      .from(schema.organizations)
      .where(eq(schema.organizations.id, organizationId));
    if (!org) throw new NotFoundException('Organization not found');
    const [country] = await this.db
      .select()
      .from(schema.countries)
      .where(eq(schema.countries.code, input.countryCode.toUpperCase()));
    if (!country || !country.campaignsEnabled) throw new ForbiddenException('Campaigns are not enabled in this country');
    return this.db.transaction(async (tx) => {
      const [brand] = await tx.insert(schema.brands).values({ organizationId, name: input.name }).returning();
      const [branch] = await tx
        .insert(schema.branches)
        .values({
          brandId: brand.id,
          name: DEFAULT_BRANCH_NAME,
          countryCode: country.code,
          currency: country.currency,
          isDefault: true,
        })
        .returning();
      await tx
        .insert(schema.brandMembers)
        .values({ userId: org.ownerUserId, brandId: brand.id, role: 'ORG_OWNER' })
        .onConflictDoNothing();
      await recordAudit(tx as unknown as Db, {
        scope: 'PLATFORM',
        actorUserId,
        action: 'BRAND_CREATED',
        subjectKind: 'BRAND',
        subjectId: brand.id,
        from: null,
        to: { name: brand.name, organizationId, countryCode: country.code, currency: country.currency },
        metadata: { branchId: branch.id, ownerUserId: org.ownerUserId },
      });
      return {
        id: brand.id,
        name: brand.name,
        organizationId,
        branchId: branch.id,
        countryCode: country.code,
        currency: country.currency,
      };
    });
  }

  async suspendOrganization(id: string, actorUserId?: string) {
    return this.setOrganizationActiveState(id, false, actorUserId);
  }

  async restoreOrganization(id: string, actorUserId?: string) {
    return this.setOrganizationActiveState(id, true, actorUserId);
  }

  private async setOrganizationActiveState(id: string, isActive: boolean, actorUserId?: string) {
    const [before] = rows<{ id: string; isActive: boolean }>(
      await this.db.execute(sql`select id, is_active as "isActive" from organizations where id = ${id}::uuid`),
    );
    if (!before) throw new NotFoundException('Organization not found');
    if (before.isActive === isActive) return { id, isActive };
    await this.db.execute(sql`update organizations set is_active = ${isActive} where id = ${id}::uuid`);
    await recordAudit(this.db, {
      scope: 'PLATFORM',
      actorUserId: actorUserId ?? null,
      actorKind: actorUserId ? 'USER' : 'SYSTEM',
      action: isActive ? 'ORGANIZATION_RESTORED' : 'ORGANIZATION_SUSPENDED',
      subjectKind: 'ORGANIZATION',
      subjectId: id,
      from: { isActive: before.isActive },
      to: { isActive },
      metadata: { effect: 'SIGN_IN_ONLY' },
    });
    return { id, isActive };
  }
}
