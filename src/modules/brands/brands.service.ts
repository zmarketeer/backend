import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, desc, eq, gte, ilike, inArray, isNull, ne, notInArray, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { BrandContext } from '../../common/auth.types.js';
import { DB, schema, type Db } from '../../db/db.js';
import { SettingsService } from '../platform/settings.service.js';
import { operatingDayAgo, zonedVisitSlot } from '../../common/local-day.js';
import { DAY_NAMES, deriveVisitWindows } from './visit-windows.js';
import { brandOfKey } from '../storage/storage.service.js';

export const DEFAULT_BRANCH_NAME = 'الفرع الافتراضي';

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
function campaignScopeOf(ctx: BrandContext) {
  if (ctx.role !== 'BRANCH_STAFF' || ctx.branchIds.length === 0) return null;
  return sql`exists (select 1 from campaign_branches cb where cb.campaign_id = ${schema.campaigns.id} and cb.branch_id in (${sql.join(
    ctx.branchIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}))`;
}

/** The same scope for a raw statement that aliases `campaigns` as `c`. */
function campaignScopeSql(ctx: BrandContext, alias: string) {
  if (ctx.role !== 'BRANCH_STAFF' || ctx.branchIds.length === 0) return sql`true`;
  return sql`exists (select 1 from campaign_branches cb where cb.campaign_id = ${sql.raw(alias)}.id and cb.branch_id in (${sql.join(
    ctx.branchIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}))`;
}

/**
 * The execution states whose visit holds a place in a window. bookVisit counts exactly these, so an
 * edit to capacity has to count them too or the two disagree about how full a day is.
 */
const SEATED_STATUSES = ['VISIT_BOOKED', 'CHECKED_IN', 'CONTENT_SUBMITTED', 'PUBLISHED', 'COMPLETED'] as const;

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

/** 14:00 reads as 2:00 م, the way every screen writes it; a refusal is read by a person. */
function timeAr(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number);
  const suffix = h < 12 ? 'ص' : 'م';
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${hour}:${String(m).padStart(2, '0')} ${suffix}`;
}

export const workingHoursSchema = z
  .array(
    z.object({
      dayOfWeek: z.number().int().min(0).max(6),
      kind: z.enum(['OPENING', 'VISIT']).default('OPENING'),
      isClosed: z.boolean().default(false),
      opensAt: hhmm.nullish(),
      closesAt: hhmm.nullish(),
    }).refine((d) => d.isClosed || (d.opensAt && d.closesAt && d.opensAt < d.closesAt), { message: 'Open days need opensAt before closesAt' }),
  )
  .refine((rows) => new Set(rows.map((r) => `${r.kind}:${r.dayOfWeek}`)).size === rows.length, { message: 'Duplicate day' });

export const visitWindowSchema = z
  .array(
    z.object({
      dayOfWeek: z.number().int().min(0).max(6),
      startsAt: hhmm,
      endsAt: hhmm,
      maxVisitors: z.number().int().min(1).max(10_000),
    }).refine((w) => w.startsAt < w.endsAt, { message: 'A window must end after it starts' }),
  )
  .refine((rows) => {
    // Two windows on the same day may not overlap, or a booking would fit both and capacity would
    // be counted twice.
    const byDay = new Map<number, { startsAt: string; endsAt: string }[]>();
    for (const row of rows) byDay.set(row.dayOfWeek, [...(byDay.get(row.dayOfWeek) ?? []), row]);
    for (const windows of byDay.values()) {
      const sorted = [...windows].sort((a, b) => a.startsAt.localeCompare(b.startsAt));
      for (let i = 1; i < sorted.length; i += 1) {
        if (sorted[i].startsAt < sorted[i - 1].endsAt) return false;
      }
    }
    return true;
  }, 'Windows on the same day may not overlap');

export const createBranchSchema = z.object({
  name: z.string().min(1),
  countryCode: z.string().length(2),
  city: z.string().optional(),
  address: z.string().optional(),
  // Free text rather than a number: a branch phone is written the way the country writes it, and the
  // platform has no reason to rewrite a number a customer will dial.
  phone: z.string().trim().max(40).nullable().optional(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  // The place in words, independent of the pin: a branch can be named before it is mapped, and a label
  // with no coordinates is still what a person calls the place.
  placeLabel: z.string().trim().max(120).nullable().optional(),
});
export const updateBranchSchema = createBranchSchema.partial().extend({
  // Closing a branch keeps its history; deleting it does not. Only a branch
  // created by mistake should ever be deleted.
  isActive: z.boolean().optional(),
});
export type CreateBranchInput = z.infer<typeof createBranchSchema>;

@Injectable()
export class BrandsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly settings: SettingsService,
  ) {}

  /** The fixed sector list, with the Arabic label a screen renders. */
  async industries() {
    return this.settings.get('industries');
  }

  /**
   * The brand's own record and the organisation's identity behind it.
   *
   * Two tables, because the sector and the handle are the brand's and the country, the registry number
   * and the logo are the organisation's: a brand is one shopfront under a company, and two brands of one
   * company share a registry number rather than each keeping a copy that can drift.
   */
  async updateProfile(
    ctx: BrandContext,
    input: {
      industry?: string;
      socialHandle?: string | null;
      countryCode?: string | null;
      registryNumber?: string | null;
      logoKey?: string | null;
    },
  ) {
    const list = await this.settings.get('industries');
    // The column holds a code. A caller that sends the Arabic label instead is understood and
    // stored as its code, so a screen reading a label back can never write one into the column.
    const industry =
      input.industry === undefined
        ? undefined
        : (list.find((row) => row.code === input.industry) ?? list.find((row) => row.labelAr === input.industry))?.code;
    if (input.industry !== undefined && !industry) {
      throw new BadRequestException('Unknown industry');
    }
    const [brand] = await this.db
      .select({ id: schema.brands.id, organizationId: schema.brands.organizationId })
      .from(schema.brands)
      .where(eq(schema.brands.id, ctx.brandId));
    if (!brand) throw new NotFoundException('Brand not found');

    // A country is one the platform knows. Storing a code nobody lists would put a country on the
    // organisation that no screen and no tax lookup can resolve.
    const countryCode = input.countryCode === undefined ? undefined : (input.countryCode?.trim().toUpperCase() || null);
    if (countryCode) {
      const [country] = await this.db
        .select({ code: schema.countries.code })
        .from(schema.countries)
        .where(eq(schema.countries.code, countryCode));
      if (!country) throw new BadRequestException('Unknown country');
    }

    // A logo is this brand's own object. The prefix check is the whole rule: an upload mints
    // `brands/<brandId>/<area>/<object>`, so a key from another brand is refused rather than stored
    // and rendered later under a link this brand should not hold.
    const logoKey = input.logoKey === undefined ? undefined : (input.logoKey?.trim() || null);
    if (logoKey) {
      const owner = brandOfKey(logoKey);
      if (owner !== brand.id.toLowerCase()) throw new BadRequestException('That file does not belong to this brand');
    }

    const [updated] = await this.db
      .update(schema.brands)
      .set({
        ...(industry !== undefined ? { industry } : {}),
        // A handle is stored without the @, so the screen can print it with one and never two.
        ...(input.socialHandle !== undefined ? { socialHandle: input.socialHandle?.replace(/^@+/, '') || null } : {}),
        updatedAt: new Date(),
      })
      .where(eq(schema.brands.id, ctx.brandId))
      .returning();
    if (!updated) throw new NotFoundException('Brand not found');

    const orgPatch = {
      ...(countryCode !== undefined ? { countryCode } : {}),
      ...(input.registryNumber !== undefined ? { registryNumber: input.registryNumber?.trim() || null } : {}),
      ...(logoKey !== undefined ? { logoKey } : {}),
    };
    const [org] =
      Object.keys(orgPatch).length > 0
        ? await this.db
            .update(schema.organizations)
            .set(orgPatch)
            .where(eq(schema.organizations.id, brand.organizationId))
            .returning({
              countryCode: schema.organizations.countryCode,
              registryNumber: schema.organizations.registryNumber,
              taxNumber: schema.organizations.taxNumber,
              logoKey: schema.organizations.logoKey,
            })
        : await this.db
            .select({
              countryCode: schema.organizations.countryCode,
              registryNumber: schema.organizations.registryNumber,
              taxNumber: schema.organizations.taxNumber,
              logoKey: schema.organizations.logoKey,
            })
            .from(schema.organizations)
            .where(eq(schema.organizations.id, brand.organizationId));

    return {
      ...updated,
      industryLabelAr: list.find((row) => row.code === updated.industry)?.labelAr ?? null,
      organizationCountryCode: org?.countryCode ?? null,
      organizationRegistryNumber: org?.registryNumber ?? null,
      organizationTaxNumber: org?.taxNumber ?? null,
      logoKey: org?.logoKey ?? null,
    };
  }

  /**
   * Take a brand out of the workspace, without deleting anything.
   *
   * The rule this route states, and the reason it is not a delete: a brand has campaigns, invitations,
   * settlements and wallet rows behind it, and deleting the row cascades every one of them away. An orphaned
   * settlement is worse than a brand that is still listed, so nothing is deleted here - the brand is archived,
   * which stops it being offered, refused and read while its history stays whole.
   *
   * Three things refuse it, each because something is still alive inside:
   *  - a campaign that has not finished (anything but DRAFT, COMPLETED or CANCELED), because influencers are
   *    being asked to work for a brand that would no longer exist;
   *  - an open closure request, because that flow freezes the wallet and decides where the money goes, and two
   *    ways to leave would let one of them move money the other is accounting for;
   *  - the organisation's only brand, because an organisation with no brand has no workspace to open, and the
   *    portal would send its people to a screen that cannot help them.
   */
  /**
   * Archive a brand named by id, for an owner of that brand.
   *
   * The portal draws «أرشفة» on every brand card, and the session's own brand is not always the card a person
   * pressed: archiving whichever brand the session happened to be on is the wrong action done confidently. So the
   * route takes the id - and proves the same thing the session route proves, from the membership row rather than
   * from the id being known.
   *
   * A brand this person is not a member of answers 404, not 403: an id that answers "forbidden" confirms the brand
   * exists, and that is the one thing a stranger should not be able to learn by trying. A member who is not an owner
   * answers 403, because they can already see the brand and the refusal is about the action.
   */
  async archiveBrandById(userId: string, brandId: string) {
    const [member] = await this.db
      .select({ role: schema.brandMembers.role })
      .from(schema.brandMembers)
      .where(and(eq(schema.brandMembers.userId, userId), eq(schema.brandMembers.brandId, brandId)))
      .limit(1);
    if (!member) throw new NotFoundException('Brand not found');
    if (member.role !== 'ORG_OWNER') {
      throw new ForbiddenException('Only an organisation owner can archive a brand');
    }
    return this.archiveBrand({ brandId, role: member.role, branchIds: [] });
  }

  async archiveBrand(ctx: BrandContext) {
    const [brand] = await this.db
      .select({ id: schema.brands.id, organizationId: schema.brands.organizationId, archivedAt: schema.brands.archivedAt })
      .from(schema.brands)
      .where(eq(schema.brands.id, ctx.brandId));
    if (!brand) throw new NotFoundException('Brand not found');
    if (brand.archivedAt) return { id: brand.id, archivedAt: brand.archivedAt };

    const [live] = await this.db
      .select({ name: schema.campaigns.name })
      .from(schema.campaigns)
      .where(
        and(
          eq(schema.campaigns.brandId, brand.id),
          notInArray(schema.campaigns.status, ['DRAFT', 'COMPLETED', 'CANCELED']),
        ),
      )
      .limit(1);
    if (live) {
      throw new ConflictException(`A campaign is still running (${live.name}); finish or cancel it before archiving the brand`);
    }

    const [closure] = await this.db
      .select({ id: schema.brandClosureRequests.id })
      .from(schema.brandClosureRequests)
      .where(and(eq(schema.brandClosureRequests.brandId, brand.id), eq(schema.brandClosureRequests.status, 'PENDING')))
      .limit(1);
    if (closure) {
      throw new ConflictException('A closure request is open for this brand; withdraw it before archiving');
    }

    const siblings = await this.db
      .select({ id: schema.brands.id })
      .from(schema.brands)
      .where(and(eq(schema.brands.organizationId, brand.organizationId), isNull(schema.brands.archivedAt)));
    if (siblings.length <= 1) {
      throw new ConflictException('This is the organisation’s only brand; an organisation with no brand has no workspace to open');
    }

    const [archived] = await this.db
      .update(schema.brands)
      .set({ archivedAt: new Date(), updatedAt: new Date() })
      .where(eq(schema.brands.id, brand.id))
      .returning({ id: schema.brands.id, archivedAt: schema.brands.archivedAt });
    return archived;
  }

  /** Creates a brand plus its default branch. Currency comes from the (campaign-enabled) country. */
  async createBrandWithDefaultBranch(db: Db, input: { organizationId: string; name: string; countryCode: string }) {
    const country = await this.requireCampaignCountry(db, input.countryCode);
    const [brand] = await db.insert(schema.brands).values({ organizationId: input.organizationId, name: input.name }).returning();
    await db.insert(schema.branches).values({
      brandId: brand.id,
      name: DEFAULT_BRANCH_NAME,
      countryCode: country.code,
      currency: country.currency,
      isDefault: true,
    });
    return brand;
  }

  /** Only countries where campaigns can be launched are allowed; their currency is the branch currency. */
  async requireCampaignCountry(db: Db, code: string) {
    const [country] = await db.select().from(schema.countries).where(eq(schema.countries.code, code.toUpperCase()));
    if (!country || !country.campaignsEnabled) throw new ForbiddenException('Campaigns are not enabled in this country');
    return country;
  }

  /** The bookable windows of one branch, grouped by day for the modal that edits them. */
  async visitWindows(ctx: BrandContext, branchId: string) {
    await this.requireBranch(ctx, branchId);
    return this.db
      .select()
      .from(schema.visitWindows)
      .where(eq(schema.visitWindows.branchId, branchId))
      .orderBy(asc(schema.visitWindows.dayOfWeek), asc(schema.visitWindows.startsAt));
  }

  /**
   * Replaces every window of a branch in one write, so the modal saves what it shows.
   *
   * The windows are the record bookings are counted against, so a replacement must not strand one.
   * Two refusals guard that, both before anything is deleted: a seated booking whose time no longer
   * falls inside any window it is given back, and a window whose capacity is smaller than the
   * bookings already seated in it on a date. Both name the date and the count, because the brand has
   * to know which day to fix rather than that something somewhere is wrong.
   */
  async setVisitWindows(ctx: BrandContext, branchId: string, rows: z.infer<typeof visitWindowSchema>) {
    const branch = await this.requireBranch(ctx, branchId);
    return this.db.transaction(async (tx) => {
      const seated = await tx
        .select({ visitAt: schema.invitations.visitAt })
        .from(schema.invitations)
        .where(
          and(
            eq(schema.invitations.branchId, branchId),
            inArray(schema.invitations.status, [...SEATED_STATUSES]),
            // A visit that already happened is history: editing the week must not be blocked by it.
            gte(schema.invitations.visitAt, new Date()),
          ),
        );
      const slots = seated
        .filter((row) => row.visitAt)
        .map((row) => zonedVisitSlot(branch.countryCode, new Date(row.visitAt as Date)));
      for (const slot of slots) {
        const covers = rows.find((w) => w.dayOfWeek === slot.dayOfWeek && w.startsAt <= slot.hhmm && slot.hhmm < w.endsAt);
        if (!covers) {
          throw new ConflictException(
            `يوجد حجز مسجَّل يوم ${slot.dateKey} الساعة ${timeAr(slot.hhmm)}، ولا يقع داخل أي موعد زيارة في هذا الحفظ. أبقِ الموعد الذي يغطيه.`,
          );
        }
      }
      for (const window of rows) {
        const inside = slots.filter((slot) => slot.dayOfWeek === window.dayOfWeek && window.startsAt <= slot.hhmm && slot.hhmm < window.endsAt);
        const perDate = new Map<string, number>();
        for (const slot of inside) perDate.set(slot.dateKey, (perDate.get(slot.dateKey) ?? 0) + 1);
        for (const [dateKey, booked] of perDate) {
          if (booked > window.maxVisitors) {
            throw new ConflictException(
              `يوم ${dateKey} فيه ${booked} حجز مسجَّل، فلا يمكن أن تكون سعة الموعد ${window.maxVisitors}. ارفع السعة أو اترك الموعد كما هو.`,
            );
          }
        }
      }
      await tx.delete(schema.visitWindows).where(eq(schema.visitWindows.branchId, branchId));
      if (rows.length) {
        await tx.insert(schema.visitWindows).values(
          rows.map((row) => ({ branchId, dayOfWeek: row.dayOfWeek, startsAt: row.startsAt, endsAt: row.endsAt, maxVisitors: row.maxVisitors })),
        );
      }
      return tx
        .select()
        .from(schema.visitWindows)
        .where(eq(schema.visitWindows.branchId, branchId))
        .orderBy(asc(schema.visitWindows.dayOfWeek), asc(schema.visitWindows.startsAt));
    });
  }

  private async requireBranch(ctx: BrandContext, branchId: string) {
    const [branch] = await this.db
      .select()
      .from(schema.branches)
      .where(and(eq(schema.branches.id, branchId), eq(schema.branches.brandId, ctx.brandId)));
    if (!branch) throw new NotFoundException('Branch not found');
    if (ctx.branchIds.length && !ctx.branchIds.includes(branchId)) throw new ForbiddenException('Branch not in scope');
    return branch;
  }

  /**
   * The list a branch card is drawn from, with the three numbers the card shows. They are counted
   * here rather than left as dashes on the screen: a dash where a number belongs reads as "we do not
   * know", and zero reads as zero, which is the truth for a branch nobody is assigned to.
   */
  /** The scope every branch read shares: this brand, narrowed to the branches the reader may see. */
  private branchScope(ctx: BrandContext) {
    return ctx.branchIds.length
      ? and(eq(schema.branches.brandId, ctx.brandId), inArray(schema.branches.id, ctx.branchIds))
      : eq(schema.branches.brandId, ctx.brandId);
  }

  /**
   * The whole list. Pickers use this: a select cannot scroll, so it needs every branch or it offers a
   * choice the brand does not have. The list screen uses `searchBranches` instead.
   */
  async listBranches(ctx: BrandContext) {
    const rows = await this.db
      .select()
      .from(schema.branches)
      .where(this.branchScope(ctx))
      .orderBy(desc(schema.branches.isDefault), asc(schema.branches.name), asc(schema.branches.id));
    return this.hydrateBranches(rows);
  }

  /** One page of the branch list, with the count the brand has, for a list that loads as it scrolls. */
  async searchBranches(ctx: BrandContext, paging: { page: number; pageSize: number; q: string }) {
    const scope = this.branchScope(ctx);
    const term = paging.q.trim();
    const where = term
      ? and(scope, or(ilike(schema.branches.name, `%${term}%`), ilike(schema.branches.city, `%${term}%`)))
      : scope;
    const [rows, [{ count }]] = await Promise.all([
      this.db
        .select()
        .from(schema.branches)
        .where(where)
        // The default branch first, then by name. A page boundary needs a stable order, and two
        // branches can share a name, so the id settles it.
        .orderBy(desc(schema.branches.isDefault), asc(schema.branches.name), asc(schema.branches.id))
        .limit(paging.pageSize)
        .offset((paging.page - 1) * paging.pageSize),
      this.db.select({ count: sql<number>`count(*)::int` }).from(schema.branches).where(where),
    ]);
    return { items: await this.hydrateBranches(rows), total: count, limit: paging.pageSize, page: paging.page };
  }

  private async hydrateBranches<T extends { id: string }>(rows: T[]) {
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.id);

    const [days, staff, campaigns] = await Promise.all([
      this.db
        .select({ branchId: schema.branchWorkingHours.branchId, n: sql<number>`count(*)::int` })
        .from(schema.branchWorkingHours)
        .where(and(inArray(schema.branchWorkingHours.branchId, ids), eq(schema.branchWorkingHours.kind, 'OPENING'), eq(schema.branchWorkingHours.isClosed, false)))
        .groupBy(schema.branchWorkingHours.branchId),
      this.db
        .select({ branchId: schema.brandMemberBranches.branchId, n: sql<number>`count(*)::int` })
        .from(schema.brandMemberBranches)
        .where(inArray(schema.brandMemberBranches.branchId, ids))
        .groupBy(schema.brandMemberBranches.branchId),
      this.db
        .select({ branchId: schema.campaignBranches.branchId, n: sql<number>`count(*)::int` })
        .from(schema.campaignBranches)
        .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.campaignBranches.campaignId))
        .where(and(inArray(schema.campaignBranches.branchId, ids), eq(schema.campaigns.status, 'ACTIVE')))
        .groupBy(schema.campaignBranches.branchId),
    ]);
    const byBranch = (list: { branchId: string; n: number }[]) => new Map(list.map((r) => [r.branchId, r.n]));
    const dayMap = byBranch(days);
    const staffMap = byBranch(staff);
    const campaignMap = byBranch(campaigns);
    return rows.map((row) => ({
      ...row,
      openDays: dayMap.get(row.id) ?? 0,
      staffCount: staffMap.get(row.id) ?? 0,
      activeCampaigns: campaignMap.get(row.id) ?? 0,
    }));
  }

  async createBranch(ctx: BrandContext, input: CreateBranchInput) {
    const country = await this.requireCampaignCountry(this.db, input.countryCode);
    const [branch] = await this.db
      .insert(schema.branches)
      .values({ ...input, countryCode: country.code, brandId: ctx.brandId, currency: country.currency })
      .returning();
    return branch;
  }

  async updateBranch(ctx: BrandContext, branchId: string, input: Partial<CreateBranchInput> & { isActive?: boolean }) {
    if (input.isActive === false) {
      const current = await this.requireBranch(ctx, branchId);
      if (current.isDefault) {
        throw new ConflictException('The default branch cannot be closed; make another branch the default first');
      }
      const [active] = await this.db
        .select({ n: sql<number>`count(*)::int` })
        .from(schema.branches)
        .where(and(eq(schema.branches.brandId, ctx.brandId), eq(schema.branches.isActive, true)));
      if ((active?.n ?? 0) <= 1) {
        throw new ConflictException('A brand needs at least one open branch');
      }
    }
    const patch: Record<string, unknown> = { ...input, updatedAt: new Date() };
    if (input.countryCode) {
      const country = await this.requireCampaignCountry(this.db, input.countryCode);
      await this.assertCountryMoveKeepsCampaignsWhole(ctx, branchId, country.code);
      patch.countryCode = country.code;
      patch.currency = country.currency;
    }
    const [row] = await this.db
      .update(schema.branches)
      .set(patch)
      .where(and(eq(schema.branches.id, branchId), eq(schema.branches.brandId, ctx.brandId)))
      .returning();
    if (!row) throw new NotFoundException();
    return row;
  }

  /**
   * A branch cannot move to another country and drag a campaign's pricing with it.
   *
   * A campaign is priced in the country its branches name, and creation refuses a selection that spans
   * two. That refusal is worth nothing if the same thing can be done afterwards by editing one branch, so
   * the edit path checks it too: a draft campaign would end up spanning two countries, and a campaign that
   * has already been priced and paid against would silently change which country's fee and VAT it was
   * charged - history rewritten by an edit on a different screen.
   */
  private async assertCountryMoveKeepsCampaignsWhole(ctx: BrandContext, branchId: string, countryCode: string) {
    const attached = await this.db
      .select({ campaignId: schema.campaignBranches.campaignId, status: schema.campaigns.status })
      .from(schema.campaignBranches)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.campaignBranches.campaignId))
      .where(eq(schema.campaignBranches.branchId, branchId));
    if (attached.length === 0) return;
    const others = await this.db
      .select({ campaignId: schema.campaignBranches.campaignId, countryCode: schema.branches.countryCode })
      .from(schema.campaignBranches)
      .innerJoin(schema.branches, eq(schema.branches.id, schema.campaignBranches.branchId))
      .where(
        and(
          inArray(
            schema.campaignBranches.campaignId,
            attached.map((row) => row.campaignId),
          ),
          ne(schema.campaignBranches.branchId, branchId),
        ),
      );
    const priced = attached.filter((row) => row.status !== 'DRAFT' && row.status !== 'CANCELED');
    if (priced.length > 0) {
      throw new ConflictException({
        code: 'BRANCH_ON_PRICED_CAMPAIGN',
        message: 'This branch is on a campaign that has already been priced, so it cannot move to another country',
        campaignIds: priced.map((row) => row.campaignId),
      });
    }
    const clash = others.filter((row) => row.countryCode && row.countryCode !== countryCode);
    if (clash.length > 0) {
      throw new ConflictException({
        code: 'BRANCH_MOVE_SPLITS_CAMPAIGN',
        message: 'Moving this branch would leave its campaign in two countries, which a campaign cannot be priced in',
        campaignIds: [...new Set(clash.map((row) => row.campaignId))],
      });
    }
  }

  /** What the branch page loads before it can edit anything. */
  async workingHours(ctx: BrandContext, branchId: string) {
    await this.requireBranch(ctx, branchId);
    return this.db
      .select()
      .from(schema.branchWorkingHours)
      .where(eq(schema.branchWorkingHours.branchId, branchId))
      .orderBy(schema.branchWorkingHours.kind, schema.branchWorkingHours.dayOfWeek);
  }

  /**
   * A branch is deleted only when nothing depends on it. Every foreign key into
   * branches cascades, so a delete that ignored campaigns would take the campaign,
   * its invitations and its coverages with it - silently.
   */
  async deleteBranch(ctx: BrandContext, branchId: string) {
    const branch = await this.requireBranch(ctx, branchId);
    if (branch.isDefault) {
      throw new ConflictException('The default branch cannot be deleted');
    }
    const siblings = await this.db
      .select({ id: schema.branches.id })
      .from(schema.branches)
      .where(eq(schema.branches.brandId, ctx.brandId));
    if (siblings.length <= 1) {
      throw new ConflictException('A brand needs at least one branch');
    }
    const [used] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.campaignBranches)
      .where(eq(schema.campaignBranches.branchId, branchId));
    if ((used?.n ?? 0) > 0) {
      throw new ConflictException(`Branch is used by ${used.n} campaign(s)`);
    }
    const [invited] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.invitations)
      .where(eq(schema.invitations.branchId, branchId));
    if ((invited?.n ?? 0) > 0) {
      throw new ConflictException(`Branch has ${invited.n} invitation(s)`);
    }
    await this.db.delete(schema.branches).where(eq(schema.branches.id, branchId));
    return { deleted: true };
  }

  async setWorkingHours(ctx: BrandContext, branchId: string, rows: z.infer<typeof workingHoursSchema>) {
    const [branch] = await this.db
      .select({ id: schema.branches.id })
      .from(schema.branches)
      .where(and(eq(schema.branches.id, branchId), eq(schema.branches.brandId, ctx.brandId)));
    if (!branch) throw new NotFoundException();
    // A visit window outside that day's opening hours offers the influencer a slot at a shut
    // branch. The rule lives here, in the one place both the portal and the API pass through.
    for (const row of rows) {
      if (row.kind !== 'VISIT' || row.isClosed || !row.opensAt || !row.closesAt) continue;
      const opening = rows.find((r) => r.kind === 'OPENING' && r.dayOfWeek === row.dayOfWeek);
      if (!opening || opening.isClosed || !opening.opensAt || !opening.closesAt) {
        throw new BadRequestException(`مواعيد الزيارة يوم ${DAY_NAMES[row.dayOfWeek]} تحتاج يوماً مفتوحاً في مواعيد العمل`);
      }
      if (row.opensAt < opening.opensAt || row.closesAt > opening.closesAt) {
        throw new BadRequestException(
          `مواعيد الزيارة يوم ${DAY_NAMES[row.dayOfWeek]} يجب أن تكون داخل مواعيد العمل (${timeAr(opening.opensAt)} إلى ${timeAr(opening.closesAt)})`,
        );
      }
    }
    await this.db.transaction(async (tx) => {
      await tx.delete(schema.branchWorkingHours).where(eq(schema.branchWorkingHours.branchId, branchId));
      if (rows.length) {
        await tx.insert(schema.branchWorkingHours).values(
          rows.map((r) => ({ branchId, kind: r.kind, dayOfWeek: r.dayOfWeek, isClosed: r.isClosed, opensAt: r.isClosed ? null : r.opensAt ?? null, closesAt: r.isClosed ? null : r.closesAt ?? null })),
        );
      }
      // Bookings are held against visit windows, so a branch with visit hours but no windows could
      // not be booked at all. A branch that has never had windows gets them from these hours in the
      // same transaction: one per open visit day, capacity one. Windows a brand has already set are
      // left alone, because they are the record bookings are counted against and an hours save must
      // not silently reset a capacity or discard a second window on the same day.
      const [existing] = await tx
        .select({ id: schema.visitWindows.id })
        .from(schema.visitWindows)
        .where(eq(schema.visitWindows.branchId, branchId))
        .limit(1);
      if (!existing) {
        const derived = deriveVisitWindows(rows).map((w) => ({ branchId, ...w }));
        if (derived.length) await tx.insert(schema.visitWindows).values(derived);
      }
    });
    return this.db.select().from(schema.branchWorkingHours).where(eq(schema.branchWorkingHours.branchId, branchId));
  }

  /** Brands the signed-in user belongs to, for the workspace switcher. */
  async listMyBrands(userId: string) {
    const rows = await this.db
      .select({
        id: schema.brands.id,
        name: schema.brands.name,
        industry: schema.brands.industry,
        socialHandle: schema.brands.socialHandle,
        role: schema.brandMembers.role,
        memberId: schema.brandMembers.id,
        organizationId: schema.organizations.id,
        organizationName: schema.organizations.name,
        // The organisation's own identity, which the portal's organisation tab prints. Null is the honest
        // answer for a company nobody has asked yet, and the screen says so rather than drawing an empty box.
        organizationCountryCode: schema.organizations.countryCode,
        organizationRegistryNumber: schema.organizations.registryNumber,
        organizationTaxNumber: schema.organizations.taxNumber,
        logoKey: schema.organizations.logoKey,
      })
      .from(schema.brandMembers)
      .innerJoin(schema.brands, eq(schema.brands.id, schema.brandMembers.brandId))
      .innerJoin(schema.organizations, eq(schema.organizations.id, schema.brands.organizationId))
      // An archived brand is not offered: the switcher is the list of workspaces a person can open, and this
      // one has been taken out of the workspace without losing a single row of its history.
      .where(and(eq(schema.brandMembers.userId, userId), isNull(schema.brands.archivedAt)));

    return Promise.all(
      rows.map(async (row) => {
        const branches = await this.db
          .select({ id: schema.branches.id, name: schema.branches.name, currency: schema.branches.currency, isDefault: schema.branches.isDefault })
          .from(schema.branches)
          .where(eq(schema.branches.brandId, row.id));
        // A branch staff member works in the branches they are assigned to, so that is their count and their
        // list. Reporting the brand's branch count to them said "three" to somebody who can open one of them,
        // which left a picker unable to tell one assignment from several and unable to name either.
        const assigned =
          row.role === 'BRANCH_STAFF'
            ? await this.db
                .select({ id: schema.branches.id, name: schema.branches.name })
                .from(schema.brandMemberBranches)
                .innerJoin(schema.branches, eq(schema.branches.id, schema.brandMemberBranches.branchId))
                .where(eq(schema.brandMemberBranches.memberId, row.memberId))
                .orderBy(asc(schema.branches.name))
            : undefined;
        const industries = await this.settings.get('industries');
        return {
          // Listed rather than spread: the membership id is read for the query above and is not part of the shape.
          id: row.id,
          name: row.name,
          industry: row.industry,
          socialHandle: row.socialHandle,
          role: row.role,
          organizationId: row.organizationId,
          organizationName: row.organizationName,
          organizationCountryCode: row.organizationCountryCode,
          organizationRegistryNumber: row.organizationRegistryNumber,
          organizationTaxNumber: row.organizationTaxNumber,
          logoKey: row.logoKey,
          industryLabelAr: industries.find((i) => i.code === row.industry)?.labelAr ?? null,
          ...(assigned ? { branches: assigned } : {}),
          branchCount: assigned ? assigned.length : branches.length,
          currencies: [...new Set(branches.map((b) => b.currency))].sort(),
          defaultBranchId: branches.find((b) => b.isDefault)?.id ?? branches[0]?.id ?? null,
        };
      }),
    );
  }

  /** Brand-level totals per currency. Never mixes currencies (no FX in Phase 1). */
  /**
   * The numbers the brand dashboard cannot get from the campaign list: how many
   * influencers this brand has actually invited, and how their accounts perform.
   * Both are null when there is nothing to measure, so the screen shows a dash
   * instead of a zero that reads like a real result.
   */
  async stats(ctx: BrandContext) {
    // The snapshot job writes `metric_snapshots.day` on the operating zone's day, so this window is read on that
    // same day. Read as `current_date - interval '15 days'` it came from Postgres's UTC clock and started a day
    // early for the first two hours of every Cairo night.
    const from = operatingDayAgo(15);
    const result = await this.db.execute(sql`
      select
        (select count(*)::int from campaigns c where c.brand_id = ${ctx.brandId}::uuid and ${campaignScopeSql(ctx, 'c')}) as campaigns,
        (select count(distinct i.influencer_id)::int
           from invitations i join campaigns c on c.id = i.campaign_id
          where c.brand_id = ${ctx.brandId}::uuid and ${campaignScopeSql(ctx, 'c')}) as participants,
        (select avg((ms.avg_likes + ms.avg_comments)::numeric / nullif(ms.followers, 0))
           from metric_snapshots ms
           join influencer_accounts ia on ia.id = ms.account_id
          where ms.day >= ${from}::date
            and ia.influencer_id in (
              select i.influencer_id from invitations i join campaigns c on c.id = i.campaign_id
               where c.brand_id = ${ctx.brandId}::uuid and ${campaignScopeSql(ctx, 'c')}
            )
        ) as engagement,
        (select case
                  when count(*) = 0 then null
                  when bool_or(ms.source = 'DEMO') and bool_or(ms.source = 'MEASURED') then 'MIXED'
                  when bool_or(ms.source = 'DEMO') then 'DEMO'
                  else 'MEASURED'
                end
           from metric_snapshots ms
           join influencer_accounts ia on ia.id = ms.account_id
          where ms.day >= ${from}::date
            and ia.influencer_id in (
              select i.influencer_id from invitations i join campaigns c on c.id = i.campaign_id
               where c.brand_id = ${ctx.brandId}::uuid and ${campaignScopeSql(ctx, 'c')}
            )
        ) as engagement_source
    `);
    const row = ((result as any).rows?.[0] ?? {}) as {
      campaigns?: number;
      participants?: number | null;
      engagement?: string | number | null;
      engagement_source?: string | null;
    };
    const campaigns = Number(row.campaigns ?? 0);
    const participants = campaigns === 0 ? null : Number(row.participants ?? 0);
    const engagement = row.engagement === null || row.engagement === undefined ? null : Number(row.engagement);
    // An average over a seeded line is a seeded average. The dashboard says which one it is drawing instead of
    // presenting a demo number as this brand's engagement.
    return {
      participatingInfluencers: participants,
      avgEngagementRate: engagement,
      avgEngagementSource: (row.engagement_source as 'DEMO' | 'MEASURED' | 'MIXED' | null) ?? null,
    };
  }

  /**
   * Committed budget and money actually paid, per currency. Spend counts approved receipts only, in the
   * currency each receipt was submitted in: a brand that bills in two currencies gets two rows, because
   * a single total would need an exchange rate nobody supplied.
   */
  async budgetByCurrency(ctx: BrandContext) {
    // Scoped like every other brand read. A campaign that spans two branches counts its whole budget in a
    // branch-scoped read: the budget belongs to the campaign, and splitting it between branches would be an
    // allocation nobody made.
    const scope = campaignScopeOf(ctx);
    const rows = await this.db
      .select({ currency: schema.campaigns.currency, budget: schema.campaigns.budget })
      .from(schema.campaigns)
      .where(and(eq(schema.campaigns.brandId, ctx.brandId), ...(scope ? [scope] : [])));
    const totals = new Map<string, number>();
    for (const r of rows) totals.set(r.currency, (totals.get(r.currency) ?? 0) + (r.budget ?? 0));

    const paid = await this.db
      .select({ currency: schema.campaignPayments.currency, amount: schema.campaignPayments.amount })
      .from(schema.campaignPayments)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.campaignPayments.campaignId))
      .where(and(eq(schema.campaigns.brandId, ctx.brandId), eq(schema.campaignPayments.status, 'APPROVED'), ...(scope ? [scope] : [])));
    const spent = new Map<string, number>();
    for (const r of paid) spent.set(r.currency, (spent.get(r.currency) ?? 0) + r.amount);

    return [...new Set([...totals.keys(), ...spent.keys()])].map((currency) => ({
      currency,
      totalBudget: totals.get(currency) ?? 0,
      spent: spent.get(currency) ?? 0,
    }));
  }
}
