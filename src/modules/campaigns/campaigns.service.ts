import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, exists, getTableColumns, ilike, inArray, isNotNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { calendarDay } from '../../common/calendar-day.js';
import type { BrandContext } from '../../common/auth.types.js';
import { COUNTRY_TIMEZONE, endOfDayOn, startOfDayOn, startOfTodayOn, todayInOperatingZone } from '../../common/local-day.js';
import { withLate } from './lateness.js';
import { tierForBands } from '../influencers/tier.js';
import { campaignCode } from './code.js';
import { missingBeforeSubmit } from './campaign-readiness.js';
import { DB, schema, type Db } from '../../db/db.js';
import { campaignCompensation, campaignContentLanguage, campaignPaymentModel, campaignStatus, campaignTypeKey } from '../../db/schema/enums.js';
import { CountriesService } from '../countries/countries.service.js';
import { assertCampaignTransition, type CampaignStatusValue } from './state.js';
import { campaignStatusChangedRows, invitationCreatedRows } from '../notifications/emitters.js';
import { SettlementsService } from './settlements.service.js';
import { BrandClosureService } from '../wallet/brand-closure.service.js';
import { BrandLedgerService } from '../wallet/brand-ledger.service.js';
import { NotificationsService, type Executor, type NotificationRow, type StagedPush } from '../notifications/notifications.service.js';
import { SettingsService } from '../platform/settings.service.js';
import { recordAudit } from '../platform/audit.service.js';
import { serviceName, writeLine } from '../../common/json-logger.js';
import { BrandSnapshotsService } from './brand-snapshots.service.js';
import { CampaignMetricsService } from './campaign-metrics.service.js';
import {
  assertInfluencersInvitables,
  campaignCountryCode,
  InvitationsService,
  inviteeSelectionSchema,
  inviteSchema,
} from './invitations.service.js';
import {
  ensureBranchVisitWindows,
  ensureCampaignVisitWindows,
  VisitsService,
  type DerivedVisitWindowNotice,
} from './visits.service.js';
import { offersCash } from './compensation.js';
import { missingCampaignWindows } from './campaign-visit-windows.js';

export {
  assertInfluencersInvitables,
  campaignCountryCode,
  ensureBranchVisitWindows,
  ensureCampaignVisitWindows,
  inviteeSelectionSchema,
  inviteSchema,
  type DerivedVisitWindowNotice,
};

// A day the database will accept: the shape alone let `0000-00-00` through and Postgres answered with a 500.
const isoDate = calendarDay;

/** The default the settings schema carries for lists; the stored number is what the screen gets. */
export const CAMPAIGN_PAGE_SIZE = 20;

/**
 * One row of the campaign list, as both the array route and the paged search build it.
 *
 * The card shows an invited/took-up ratio and a reach figure, so the counts are computed here rather
 * than asked for campaign by campaign from the screen.
 */
const campaignListColumns = {
  ...getTableColumns(schema.campaigns),
  invited: sql<number>`count(${schema.invitations.id})::int`,
  // Accepted means the influencer took the offer: the agreement axis reached ACCEPTED or COMPLETED.
  accepted: sql<number>`(count(${schema.invitations.id}) filter (where ${schema.invitations.status} in ('ACCEPTED', 'COMPLETED')))::int`,
  // What the campaign asks for, as the set the wizard wrote. A subquery for the same reason reach is
  // one: campaign_types is one-to-many from a campaign, and joining it beside invitations would
  // multiply the invitation counts by the number of types.
  types: sql<string[]>`coalesce((
    select json_agg(t.type::text order by t.type::text)
    from campaign_types t where t.campaign_id = campaigns.id
  ), '[]'::json)`,
  // Reach is a subquery rather than a second join: daily metrics are one-to-many from a campaign too,
  // and joining both at once would multiply each count by the other's row count.
  // Null, never zero, when the campaign has no reading: the card says the figure is not there yet, and a zero
  // would say the campaign reached nobody.
  reach: sql<number | null>`(select sum(m.reach) from campaign_daily_metrics m where m.campaign_id = ${schema.campaigns.id})::int`,
  // The platforms the campaign actually runs on: the ones its invited influencers hold and the ones its
  // coverages were submitted on. Derived rather than stored, so the card's row can never disagree with
  // the work; a campaign with nobody in it yet derives nothing and the screen draws no row.
  platforms: sql<string[]>`coalesce((
    select json_agg(distinct p.platform) from (
      select c.platform as platform
        from coverages c join invitations i on i.id = c.invitation_id
        where i.campaign_id = campaigns.id
      union
      select a.platform as platform
        from influencer_accounts a join invitations i2 on i2.influencer_id = a.influencer_id
        where i2.campaign_id = campaigns.id
    ) p
  ), '[]'::json)`,
};

/**
 * The campaign status filter, derived from the state machine's own enum.
 *
 * It was a hand-written list beside `campaign_status`, and it fell one value behind: AWAITING_PAYMENT
 * was a real status the portal asked for and the filter refused with a 400, which is how the billing
 * page stopped rendering. A filter that names its own subset of an enum the code already owns is the
 * same bug waiting to happen, so this one names nothing.
 */
export const campaignStatusFilter = z.enum(campaignStatus.enumValues);

export const campaignSearchSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).optional(),
  status: campaignStatusFilter.optional(),
  /** A name search. */
  q: z.string().trim().max(120).optional(),
  /** One of the campaign types the wizard writes, so the list can be narrowed to one kind of work. */
  type: z.enum(['BRANCH_VISIT', 'DELIVERY_REVIEW', 'POST_SHARE', 'POST_PUBLISH']).optional(),
});

/** The gift block, in the design's four fields. Its currency is the campaign's, never the caller's. */
export const campaignGiftInputSchema = z.object({
  giftName: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
  quantity: z.number().int().min(1).optional(),
  price: z.number().int().min(0).optional(),
});

/**
 * A hashtag or a mention, as the brand typed it and as it is stored.
 *
 * The sigil is a rendering choice, not data: stored without it, so counting and comparing are one operation
 * and two readers cannot disagree about whether "#summer" and "summer" are the same tag. Duplicates are
 * dropped case-insensitively, keeping the brand's own casing for display, because a list that renders the
 * same tag twice is a list nobody proof-reads.
 */
const handleList = (sigil: '#' | '@') =>
  z
    .array(z.string().trim().min(1).max(80))
    .max(30)
    .optional()
    .transform((list) => {
      if (!list) return undefined;
      const seen = new Set<string>();
      const out: string[] = [];
      for (const raw of list) {
        const value = raw.startsWith(sigil) ? raw.slice(1).trim() : raw.trim();
        if (!value) continue;
        const key = value.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(value);
      }
      return out;
    });

/**
 * A window the campaign can be worked at one branch.
 *
 * `startsAt` and `endsAt` are local wall-clock times at that branch, "HH:MM", not instants: a window is what
 * a person reads off a rota, and turning it into an instant needs the branch's timezone, which the screen
 * that draws it already has. A window that ends before it starts is refused here rather than stored and
 * drawn backwards.
 */
export const campaignBranchSlotSchema = z
  .object({
    branchId: z.string().uuid(),
    weekday: z.number().int().min(0).max(6),
    startsAt: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/, 'startsAt is a local time, HH:MM'),
    endsAt: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/, 'endsAt is a local time, HH:MM'),
  })
  .refine((v) => v.startsAt < v.endsAt, { message: 'A window has to end after it starts', path: ['endsAt'] });

export const createCampaignSchema = z
  .object({
    name: z.string().min(1),
    brief: z.string().max(5000).optional(),
    /**
     * What the campaign asks her to post, in writing. Plain text on purpose: there is no renderer in the API,
     * and a rich-text field nobody sanitises is a stored XSS waiting for the first console that renders it.
     */
    contentInstructions: z.string().max(5000).optional(),
    hashtags: handleList('#'),
    mentions: handleList('@'),
    landingUrl: z.string().url().optional(),
    /**
     * Optional, because a draft is created with a name and filled in over the wizard's four steps. The
     * period is required at submit instead, where `missingBeforeSubmit` names it in the screen's own words.
     */
    startsOn: isoDate.optional(),
    endsOn: isoDate.optional(),
    /**
     * The last day an invitation is accepted. Optional because a campaign written before the field existed
     * has none; when it is given it must fall on or before the campaign's own end, because a deadline that
     * outlives the campaign can only ever expire invitations for work that is already over.
     */
    invitationDeadline: isoDate.optional(),
    /**
     * What the campaign asks for. Copied onto every invitation it sends.
     *
     * Required. It used to be optional, and every campaign on the platform was created without one: 0 of 20
     * campaigns and 101 of 101 invitations carried a deliverable, so the influencer's screen told her, truthfully
     * and uselessly, that no requirements had been recorded. A campaign that names no work is a campaign that
     * cannot be briefed, priced against a deliverable or disputed later, so the API now refuses to create one.
     * Existing rows are left null on purpose: writing a scope nobody wrote is the same class of mistake as a
     * forged acceptance, and it is the artefact a dispute would read as evidence.
     */
    deliverables: z
      .array(
        z.object({
          key: z.string().trim().min(1).max(60),
          platform: z.string().trim().min(1).max(30),
          format: z.string().trim().min(1).max(30),
          quantity: z.number().int().min(1).max(20).default(1),
        }),
      )
      .min(1, 'A campaign has to name at least one deliverable')
      .max(20),
    budget: z.number().int().min(0).optional(),
    branchIds: z.array(z.string().uuid()).min(1).optional(),
    /**
     * The mechanisms the campaign asks for. Multi-select, and it gates nothing: a campaign that is both
     * a branch visit and a post share is an ordinary campaign, not an edge case.
     */
    types: z.array(z.enum(campaignTypeKey.enumValues)).default([]),
    /**
     * How the campaign pays. Absent means the caller did not say, and the budget decides below. Null is
     * a real answer: the campaign offers no money at all, which the design allows because money and gift
     * are chosen independently.
     */
    paymentModel: z.enum(campaignPaymentModel.enumValues).nullable().optional(),
    amountPerInfluencer: z.number().int().min(1).optional(),
    /**
     * Cash or gift. Absent means cash, which is what every campaign before this column was. A gift campaign
     * offers no amount at all: its invitations carry a null offer, and the platform's revenue is a fixed fee
     * per participating influencer.
     */
    compensation: z.enum(campaignCompensation.enumValues).optional(),
    gift: campaignGiftInputSchema.optional(),
    /**
     * The language the content is expected in. Absent means nobody has said, and a campaign written before
     * this field existed reads null - which is not the same answer as "Arabic" and is not filled in for it.
     */
    contentLanguage: z.enum(campaignContentLanguage.enumValues).optional(),
    /** Whether the content needs review before it counts. Stored and read back; nothing gates on it yet. */
    requiresContentReview: z.boolean().optional(),
    /** A voucher campaign's terms. The value is in the campaign's own currency, from its branches. */
    voucherName: z.string().trim().max(120).optional(),
    voucherDescription: z.string().trim().max(1000).optional(),
    voucherValue: z.number().int().min(0).optional(),
    /** The hours it can be worked at each branch: several windows per branch, none for a branch without. */
    branchSlots: z.array(campaignBranchSlotSchema).max(200).optional(),
  })
  .superRefine((v, ctx) => {
    // A window at a branch the campaign does not include is an hour nobody can be booked into, so the two
    // are checked against each other here rather than left to look plausible on a screen.
    if (v.branchSlots?.length && v.branchIds?.length) {
      const included = new Set(v.branchIds);
      for (const [index, slot] of v.branchSlots.entries()) {
        if (!included.has(slot.branchId)) {
          ctx.addIssue({ code: 'custom', path: ['branchSlots', index, 'branchId'], message: 'This branch is not one of the campaign\'s branches' });
        }
      }
    }
  })
  .refine((v) => v.startsOn === undefined || v.endsOn === undefined || v.startsOn <= v.endsOn, {
    message: 'endsOn must be on or after startsOn',
  })
  // The deadline is checked against the campaign's own end, not against today: a campaign created for a
  // season can legitimately set its deadline weeks ahead, and refusing a past-looking date here would stop
  // a brand from backfilling a campaign that already ran.
  .refine((v) => v.invitationDeadline === undefined || v.endsOn === undefined || v.invitationDeadline <= v.endsOn, {
    message: 'invitationDeadline must be on or before endsOn',
  })
  .superRefine((v, ctx) => {
    // A fixed amount is not a budget: the design asks for one or the other under the money card, and a
    // row carrying both would leave two numbers claiming to be what the campaign pays.
    if (v.paymentModel === 'PER_INFLUENCER') {
      if (v.amountPerInfluencer === undefined) {
        ctx.addIssue({ code: 'custom', path: ['amountPerInfluencer'], message: 'A fixed amount per influencer needs the amount' });
      }
      if (v.budget !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['budget'], message: 'A fixed amount per influencer is not a campaign budget' });
      }
    }
    if (v.paymentModel === 'CAMPAIGN_TOTAL' && v.amountPerInfluencer !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['amountPerInfluencer'], message: 'A campaign budget has no fixed amount per influencer' });
    }
    // A campaign that pays in kind - a gift, a voucher - offers no amount, so a per-influencer amount or a
    // budget would be money the campaign does not have. It is still per influencer: that is what the fixed
    // fee multiplies. One block for both, because the money model is one model.
    if (v.compensation !== undefined && !offersCash(v.compensation)) {
      if (v.paymentModel !== undefined && v.paymentModel !== 'PER_INFLUENCER') {
        ctx.addIssue({ code: 'custom', path: ['paymentModel'], message: 'A campaign that pays in kind pays per influencer, not a campaign total' });
      }
      if (v.amountPerInfluencer !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['amountPerInfluencer'], message: 'A campaign that pays in kind offers no amount: the gift or the voucher is the value' });
      }
      if (v.budget !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['budget'], message: 'A campaign that pays in kind has no budget' });
      }
    }
  });

export const updateCampaignSchema = z.object({
  name: z.string().min(1).optional(),
  brief: z.string().max(5000).optional(),
  contentInstructions: z.string().max(5000).optional(),
  hashtags: handleList('#'),
  mentions: handleList('@'),
  landingUrl: z.string().url().optional(),
  startsOn: isoDate.optional(),
  endsOn: isoDate.optional(),
  /**
   * The last day an invitation is accepted. Nullable as well as optional: a brand that clears the field in
   * the portal means "no deadline", and a control that can be set but never cleared is the same lie as one
   * that cannot be set at all.
   *
   * The two rules that make it a deadline rather than a date are checked against the stored campaign in
   * `update()`, because both depend on the row: it cannot be in the past, and it cannot fall after `endsOn`
   * - an invitation acceptable after the campaign is over is not a deadline. `endsOn` may move in the same
   * patch, so the comparison is against the endsOn the campaign will have, not the one it had.
   */
  invitationDeadline: isoDate.nullable().optional(),
  /**
   * The money block, which is the wizard's second step and could not be saved at all before this.
   *
   * Every one of these accepts an explicit null as well as being omitted, and the two mean different
   * things: omitted is "this patch does not touch it", null is "the brand removed it". A brand who takes
   * the money out of a campaign and finds it back on the page is the same lie as one whose typed budget
   * never reached the row.
   */
  budget: z.number().int().min(0).nullable().optional(),
  paymentModel: z.enum(campaignPaymentModel.enumValues).nullable().optional(),
  amountPerInfluencer: z.number().int().min(1).nullable().optional(),
  compensation: z.enum(campaignCompensation.enumValues).optional(),
  gift: campaignGiftInputSchema.nullable().optional(),
  types: z.array(z.enum(campaignTypeKey.enumValues)).optional(),
  deliverables: z
    .array(
      z.object({
        key: z.string().trim().min(1).max(60),
        platform: z.string().trim().min(1).max(30),
        format: z.string().trim().min(1).max(30),
        quantity: z.number().int().min(1).max(20).default(1),
      }),
    )
    .max(20)
    .nullable()
    .optional(),
  branchIds: z.array(z.string().uuid()).min(1).optional(),
  contentLanguage: z.enum(campaignContentLanguage.enumValues).nullable().optional(),
  requiresContentReview: z.boolean().optional(),
  voucherName: z.string().trim().max(120).nullable().optional(),
  voucherDescription: z.string().trim().max(1000).nullable().optional(),
  voucherValue: z.number().int().min(0).nullable().optional(),
  /** The whole set, not a delta: a window removed is a window deleted, as a gift removed is a gift deleted. */
  branchSlots: z.array(campaignBranchSlotSchema).max(200).optional(),
});

@Injectable()
export class CampaignsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly countries: CountriesService,
    private readonly notifications: NotificationsService,
    private readonly settings: SettingsService,
    private readonly settlements: SettlementsService,
    private readonly brandLedger: BrandLedgerService,
    private readonly closure: BrandClosureService,
    private readonly invitations: InvitationsService,
    private readonly visits: VisitsService,
    private readonly metrics: CampaignMetricsService,
    private readonly snapshots: BrandSnapshotsService,
  ) {}

  /**
   * A campaign targets branches of exactly one currency and one country; mixing currencies is refused
   * (no FX in Phase 1) and so is mixing countries. The country rule is not implied by the currency
   * rule: two countries could share a currency, and a campaign that spanned them would be a campaign
   * whose visit slots, holidays and pricing belong to two legal regimes.
   */
  async resolveCurrency(ctx: BrandContext, branchIds?: string[]) {
    const branches = await this.db
      .select({ id: schema.branches.id, currency: schema.branches.currency, countryCode: schema.branches.countryCode })
      .from(schema.branches)
      .where(eq(schema.branches.brandId, ctx.brandId));
    if (branches.length === 0) throw new BadRequestException('Create a branch before a campaign');
    const selected = branchIds?.length ? branches.filter((b) => branchIds.includes(b.id)) : branches;
    if (selected.length !== (branchIds?.length ?? branches.length)) {
      throw new BadRequestException('Some branches do not belong to this brand');
    }
    const currencies = [...new Set(selected.map((b) => b.currency))];
    if (currencies.length > 1) {
      throw new BadRequestException({ message: 'A campaign cannot mix currencies', currencies });
    }
    const countries = [...new Set(selected.map((b) => b.countryCode))];
    if (countries.length > 1) {
      throw new BadRequestException({ message: 'A campaign cannot span more than one country', countries });
    }
    const enabled = await this.countries.currencies();
    if (!enabled.includes(currencies[0])) {
      throw new BadRequestException('Currency is not enabled for campaigns');
    }
    return { currency: currencies[0], branchIds: selected.map((b) => b.id) };
  }

  /** The organization a brand's rows are written under, so the brand can read them back. */
  private async organizationOf(brandId: string): Promise<string | null> {
    const [brand] = await this.db
      .select({ organizationId: schema.brands.organizationId })
      .from(schema.brands)
      .where(eq(schema.brands.id, brandId));
    return brand?.organizationId ?? null;
  }

  async create(ctx: BrandContext, input: z.infer<typeof createCampaignSchema>) {
    // A brand on its way out does not open new commitments: the closure request freezes spend, and this is the
    // first of the three places that would otherwise let it keep trading while the review reads its balance.
    await this.closure.assertCanSpend(ctx.brandId, 'CAMPAIGN');
    const { currency, branchIds } = await this.resolveCurrency(ctx, input.branchIds);
    // A caller that names no payment model still has to mean something: a budget means the campaign pays
    // a total, and no budget means it offers no money. Every row that existed before the column was
    // backfilled to CAMPAIGN_TOTAL for the same reason.
    const compensation = input.compensation ?? 'CASH';
    const paymentModel =
      !offersCash(compensation)
        ? 'PER_INFLUENCER'
        : input.paymentModel === undefined
          ? input.budget === undefined
            ? null
            : 'CAMPAIGN_TOTAL'
          : input.paymentModel;
    const created = await this.db.transaction(async (tx) => {
      const [campaign] = await tx
        .insert(schema.campaigns)
        .values({
          brandId: ctx.brandId,
          name: input.name,
          brief: input.brief,
          contentInstructions: input.contentInstructions ?? null,
          hashtags: input.hashtags ?? [],
          mentions: input.mentions ?? [],
          landingUrl: input.landingUrl,
          startsOn: input.startsOn,
          endsOn: input.endsOn,
          invitationDeadline: input.invitationDeadline ?? null,
          deliverables: input.deliverables ?? null,
          budget: input.budget,
          currency,
          paymentModel,
          compensation,
          amountPerInfluencer: paymentModel === 'PER_INFLUENCER' ? input.amountPerInfluencer : null,
          contentLanguage: input.contentLanguage ?? null,
          requiresContentReview: input.requiresContentReview ?? false,
          voucherName: input.voucherName ?? null,
          voucherDescription: input.voucherDescription ?? null,
          voucherValue: input.voucherValue ?? null,
        })
        .returning();
      await tx.insert(schema.campaignBranches).values(branchIds.map((branchId) => ({ campaignId: campaign.id, branchId })));
      if (input.branchSlots?.length) {
        await tx.insert(schema.campaignBranchSlots).values(input.branchSlots.map((slot) => ({ campaignId: campaign.id, ...slot })));
      }
      if (input.types.length > 0) {
        await tx.insert(schema.campaignTypes).values(input.types.map((type) => ({ campaignId: campaign.id, type })));
      }
      if (input.gift) {
        // The gift's currency is the campaign's own, read from its branches, not anything the caller sent.
        await tx.insert(schema.campaignGifts).values({ campaignId: campaign.id, ...input.gift, currency });
      }
      return { ...campaign, branchIds, types: input.types, gift: input.gift ?? null, branchSlots: input.branchSlots ?? [] };
    });
    await recordAudit(this.db, {
      scope: 'BRAND',
      organizationId: await this.organizationOf(ctx.brandId),
      actorUserId: null,
      actorKind: 'SYSTEM',
      action: 'CAMPAIGN_CREATED',
      subjectKind: 'CAMPAIGN',
      subjectId: created.id,
      from: null,
      to: { name: created.name, status: created.status, budget: created.budget, currency: created.currency },
      metadata: { brandId: ctx.brandId },
    });
    return created;
  }

  /**
   * The brand's campaigns, each with how many influencers were invited and how many took the offer up.
   * Both counts live on the invitation rows, and the card shows them as one ratio, so they are counted
   * in the same query rather than asked for campaign by campaign from the screen.
   */
  async list(ctx: BrandContext, status?: CampaignStatusValue) {
    // Visibility follows the branch scope: a campaign that touches her branch is one she has work in, so it appears;
    // one that does not touch it is not hers to see at all.
    const scope = this.branchScope(ctx);
    const where = and(
      eq(schema.campaigns.brandId, ctx.brandId),
      ...(status ? [eq(schema.campaigns.status, status)] : []),
      ...(scope ? [scope] : []),
    );
    const rows = await this.db
      .select(campaignListColumns)
      .from(schema.campaigns)
      .leftJoin(schema.invitations, eq(schema.invitations.campaignId, schema.campaigns.id))
      .where(where)
      .groupBy(schema.campaigns.id)
      .orderBy(desc(schema.campaigns.createdAt));
    // The code is derived, not stored, so it is added where the rows are read rather than written to a column. The
    // array route is what the pickers and the billing summary use, so it carries the code too.
    return rows.map((row) => ({ ...row, code: campaignCode(row.id) }));
  }

  /**
   * The campaign list screen's page of campaigns, with the count the filter matches.
   *
   * The array route above returns every campaign of the brand, which the pickers and the billing
   * summary want and the list screen does not: a list that draws a page must say how many there are.
   */
  async search(ctx: BrandContext, input: z.infer<typeof campaignSearchSchema>) {
    const pageSize = input.pageSize ?? (await this.settings.get('lists')).pageSize;
    const parts = [eq(schema.campaigns.brandId, ctx.brandId)];
    const scope = this.branchScope(ctx);
    if (scope) parts.push(scope);
    if (input.status) parts.push(eq(schema.campaigns.status, input.status));
    if (input.q) parts.push(ilike(schema.campaigns.name, `%${input.q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`));
    if (input.type) {
      parts.push(sql`exists (select 1 from campaign_types t where t.campaign_id = ${schema.campaigns.id} and t.type::text = ${input.type})`);
    }
    const where = and(...parts);

    const [items, [{ count }]] = await Promise.all([
      this.db
        .select(campaignListColumns)
        .from(schema.campaigns)
        .leftJoin(schema.invitations, eq(schema.invitations.campaignId, schema.campaigns.id))
        .where(where)
        .groupBy(schema.campaigns.id)
        // Total order so a page boundary cannot repeat or skip a campaign created in the same instant.
        .orderBy(desc(schema.campaigns.createdAt), desc(schema.campaigns.id))
        .limit(pageSize)
        .offset((input.page - 1) * pageSize),
      this.db.select({ count: sql<number>`count(*)::int` }).from(schema.campaigns).where(where),
    ]);
    // The code is derived here rather than stored: one function, one answer, and no column to backfill.
    return { items: items.map((row) => ({ ...row, code: campaignCode(row.id) })), total: count, limit: pageSize, page: input.page };
  }

  /**
   * One campaign's settlement ledger, for the brand that owns it.
   *
   * The ownership check is the same shape every brand read uses: the campaign is reached through the
   * caller's brand, so another brand's campaign answers 404 rather than its money.
   */
  async settlementsFor(ctx: BrandContext, campaignId: string) {
    const [campaign] = await this.db
      .select({ id: schema.campaigns.id })
      .from(schema.campaigns)
      .where(and(eq(schema.campaigns.id, campaignId), eq(schema.campaigns.brandId, ctx.brandId)));
    if (!campaign) throw new NotFoundException('Campaign not found');
    return this.settlements.forCampaign(campaignId);
  }

  /**
   * The branch scope as a predicate on a campaign, or null when the caller is brand-wide.
   *
   * Visibility, not attribution: a campaign touching her branch appears in her list, and one that does not touch it
   * does not. What the row then says about numbers is the detail read's job, and it is scoped separately - a campaign
   * in three branches must not report the campaign's totals to one of them.
   */
  private branchScope(ctx: BrandContext) {
    if (ctx.role !== 'BRANCH_STAFF' || ctx.branchIds.length === 0) return null;
    return exists(
      this.db
        .select({ one: sql`1` })
        .from(schema.campaignBranches)
        .where(
          and(
            eq(schema.campaignBranches.campaignId, schema.campaigns.id),
            inArray(schema.campaignBranches.branchId, ctx.branchIds),
          ),
        ),
    );
  }

  async detail(ctx: BrandContext, id: string) {
    const [campaign] = await this.db
      .select()
      .from(schema.campaigns)
      .where(and(eq(schema.campaigns.id, id), eq(schema.campaigns.brandId, ctx.brandId)));
    if (!campaign) throw new NotFoundException('Campaign not found');
    // Her branch's rows only. A campaign running in three branches has three sets of participants, offers and
    // coverages, and the campaign's totals belong to whoever owns the whole campaign.
    const scopedToBranches = ctx.role === 'BRANCH_STAFF' && ctx.branchIds.length > 0;
    const invitations = await this.db
      .select({
        id: schema.invitations.id,
        influencerId: schema.invitations.influencerId,
        influencerName: schema.influencers.displayName,
        status: schema.invitations.status,
        executionStatus: schema.invitations.executionStatus,
        offerNet: schema.invitations.offerNet,
        // Where that number came from - the offer's origin, not the agreement's. Null on rows written before the
        // column, which the screen reports as NOT_RECORDED rather than inferring from her rate today.
        offerSource: schema.invitations.offerSource,
        // What she asked for instead, so the brand's row can show the number it is being asked to
        // approve rather than only the state it is in.
        proposedNet: schema.invitations.proposedNet,
        proposedAt: schema.invitations.proposedAt,
        // When the brand approved her counter-offer. It is what makes the settled figure proposedNet
        // rather than offerNet, so a screen that sums money needs it in the payload instead of
        // inferring it from the status.
        priceApprovedAt: schema.invitations.priceApprovedAt,
        visitAt: schema.invitations.visitAt,
        // When the invitation was written. The portal prefills the add-participant amount from the campaign's most
        // recently agreed invitation, and without a timestamp on the row it could only guess from array order - a
        // guess it rightly refused to make. Every invitation carries it, agreed or not: which ones are agreed is
        // the screen's own filter, and the field is a fact about the row rather than a verdict on it.
        createdAt: schema.invitations.createdAt,
        // The row's own campaign. It was in the response schema and not in this select, so the document promised a
        // field the payload never carried; the screen groups by campaign when it reads a row out of this list.
        campaignId: schema.invitations.campaignId,
        branchId: schema.invitations.branchId,
        // The branch's country decides which day the visit belonged to, so lateness is read in
        // the branch's own timezone rather than the server's.
        countryCode: schema.branches.countryCode,
      })
      .from(schema.invitations)
      .innerJoin(schema.influencers, eq(schema.influencers.id, schema.invitations.influencerId))
      .leftJoin(schema.branches, eq(schema.branches.id, schema.invitations.branchId))
      .where(
        and(
          eq(schema.invitations.campaignId, id),
          ...(scopedToBranches ? [inArray(schema.invitations.branchId, ctx.branchIds)] : []),
        ),
      );
    const branches = await this.db
      .select({ id: schema.campaignBranches.branchId })
      .from(schema.campaignBranches)
      .where(eq(schema.campaignBranches.campaignId, id));
    // This brand's own rating of each invited influencer for this campaign, so the invitation row
    // can show the score it already gave instead of offering a form that looks unanswered.
    const ratings = await this.db
      .select({
        influencerId: schema.influencerRatings.influencerId,
        score: schema.influencerRatings.score,
        comment: schema.influencerRatings.comment,
      })
      .from(schema.influencerRatings)
      .where(and(eq(schema.influencerRatings.campaignId, id), eq(schema.influencerRatings.brandId, ctx.brandId)));
    const byInfluencer = new Map(ratings.map((row) => [row.influencerId, { score: row.score, comment: row.comment }]));
    // الفئة, computed rather than read off the row: the stored column is hand-set and obsolete, and the offers
    // table sits one click from the discovery tile that led to it. Both compute the band from the follower bands
    // and the same numbers - her largest verified channel and her best engagement - so the two screens cannot
    // call the same person two different tiers (#513).
    const [tierBands, bandRows] = await Promise.all([
      this.settings.get('tiers'),
      invitations.length === 0
        ? Promise.resolve([])
        : this.db
            .select({
              influencerId: schema.influencerAccounts.influencerId,
              followers: sql<number>`max(${schema.influencerAccounts.followers})::int`,
              // Null when no verified channel carries an engagement reading: an absence, which the band treats as
              // no engagement rather than a perfect one.
              engagementRate: sql<number | null>`max(${schema.influencerAccounts.engagementRate})`,
            })
            .from(schema.influencerAccounts)
            .where(
              and(
                inArray(
                  schema.influencerAccounts.influencerId,
                  [...new Set(invitations.map((row) => row.influencerId))],
                ),
                // The same accounts an advertiser-facing read sees anywhere else: a typed handle nobody verified
                // cannot lift somebody into a tier.
                eq(schema.influencerAccounts.status, 'VERIFIED'),
              ),
            )
            .groupBy(schema.influencerAccounts.influencerId),
    ]);
    const bandByInfluencer = new Map(
      bandRows.map((row) => [
        row.influencerId,
        tierForBands(tierBands, { followers: row.followers, engagementRate: row.engagementRate }),
      ]),
    );
    const slots = await this.db
      .select({
        branchId: schema.campaignBranchSlots.branchId,
        weekday: schema.campaignBranchSlots.weekday,
        startsAt: schema.campaignBranchSlots.startsAt,
        endsAt: schema.campaignBranchSlots.endsAt,
      })
      .from(schema.campaignBranchSlots)
      .where(eq(schema.campaignBranchSlots.campaignId, id))
      .orderBy(schema.campaignBranchSlots.branchId, schema.campaignBranchSlots.weekday, schema.campaignBranchSlots.startsAt);
    return {
      ...campaign,
      // The same derived code the list carries, from the same function, so a card and its detail cannot disagree.
      code: campaignCode(campaign.id),
      branchIds: branches.map((row) => row.id),
      // How many branches it runs in, so a shared campaign cannot read as a single-branch one.
      branchCount: branches.length,
      // True when this payload is one branch's part of the campaign: the invitations are hers and so are the figures
      // summed from them. The screen says it in words; the server says which of the two it is.
      figuresScopedToBranches: scopedToBranches,
      branchSlots: slots,
      // The chosen windows the branch no longer has. The times stay the record - she is still refused rather than
      // quietly moved to the branch's current hours - but the brand has to see it here, or the first person to
      // notice is an influencer who cannot book and has nothing to tell them.
      branchSlotsMissing: await missingCampaignWindows(this.db, id),
      invitations: withLate(invitations, (await this.settings.get('visits')).noShowGraceHours).map((invitation) => ({
        ...invitation,
        myRating: byInfluencer.get(invitation.influencerId) ?? null,
        // A profile with no verified channel is not untiered: the platform still calls her something, and discovery
        // calls her the floor band. The same reading here keeps the two screens agreeing.
        tier: bandByInfluencer.get(invitation.influencerId) ?? tierForBands(tierBands, { followers: 0, engagementRate: null }),
      })),
    };
  }

  /**
   * Deletes a campaign that never left the brand's hands. A draft that was sent for approval and
   * refused comes back here, and until now the only way out of an abandoned draft was to launch it,
   * which is worse than leaving it. Anything that was ever approved, paid or launched keeps its
   * record: invitations exist against it, money may have moved, and a delete would take that out from
   * under a settlement. Those are closed with CANCELED or COMPLETED, never deleted.
   */
  async remove(ctx: BrandContext, id: string) {
    const [campaign] = await this.db
      .select({ id: schema.campaigns.id, status: schema.campaigns.status })
      .from(schema.campaigns)
      .where(and(eq(schema.campaigns.id, id), eq(schema.campaigns.brandId, ctx.brandId)));
    if (!campaign) throw new NotFoundException('Campaign not found');
    if (campaign.status !== 'DRAFT') {
      throw new ConflictException({
        code: 'CAMPAIGN_NOT_DELETABLE',
        message: 'A campaign that has been sent for approval, paid or launched keeps its record; close it instead of deleting it',
        status: campaign.status,
      });
    }
    const deleted = await this.db
      .select({ name: schema.campaigns.name, budget: schema.campaigns.budget, currency: schema.campaigns.currency })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, id));
    // Defensive, because the status is the real gate: a draft carrying a payment is a campaign money
    // touched, and a delete would remove the only record of it.
    const [payment] = await this.db
      .select({ id: schema.campaignPayments.id })
      .from(schema.campaignPayments)
      .where(eq(schema.campaignPayments.campaignId, campaign.id))
      .limit(1);
    if (payment) {
      throw new ConflictException({
        code: 'CAMPAIGN_HAS_PAYMENT',
        message: 'This campaign has a payment against it, so it cannot be deleted',
      });
    }
    await this.db.delete(schema.campaigns).where(eq(schema.campaigns.id, campaign.id));
    // The row is all that survives a delete, so it carries what was deleted rather than only that
    // something was.
    await recordAudit(this.db, {
      scope: 'BRAND',
      organizationId: await this.organizationOf(ctx.brandId),
      actorUserId: null,
      actorKind: 'SYSTEM',
      action: 'CAMPAIGN_DELETED',
      subjectKind: 'CAMPAIGN',
      subjectId: campaign.id,
      from: { name: deleted[0]?.name, budget: deleted[0]?.budget, currency: deleted[0]?.currency, status: campaign.status },
      to: null,
      metadata: { brandId: ctx.brandId },
    });
    return { deleted: true };
  }

  /**
   * The date rules that need the stored row, checked before anything is written.
   *
   * A create validates these inside its own schema because everything it needs is in the payload. An update
   * does not have that luxury: `endsOn` may move in the same patch, so a deadline is compared against the
   * endsOn the campaign will have. `invitationDeadline` decides whether an invitation is alive, so it is the
   * one date where a plausible-looking write that nothing checks is worst.
   */
  private assertEditableDates(
    campaign: typeof schema.campaigns.$inferSelect,
    patch: z.infer<typeof updateCampaignSchema>,
  ) {
    const endsOn = patch.endsOn ?? campaign.endsOn;
    const startsOn = patch.startsOn ?? campaign.startsOn;
    if (startsOn && endsOn && startsOn > endsOn) {
      throw this.dateRefusal('endsOn', 'ENDS_BEFORE_STARTS', 'endsOn must be on or after startsOn');
    }
    if (patch.invitationDeadline === undefined || patch.invitationDeadline === null) return;
    // The stored dates are calendar days with no zone, so "today" has to be the same day the person typing it
    // means. Reading it from the server's UTC clock made a deadline of "yesterday" acceptable between midnight
    // and two in the morning, because for those two hours the server was still on the day before.
    const today = todayInOperatingZone();
    // A deadline the campaign already carries is not refused for being in the past: create allows one on purpose
    // ("refusing a past-looking date here would stop a brand from backfilling a campaign that already ran"), and
    // the wizard saves the whole form, so a draft written with a past deadline could never be saved again - on
    // 2026-12-28 that is exactly what refused a draft save the person had no way to fix. A change to a new past
    // date is still refused, because that is somebody typing one.
    if (patch.invitationDeadline < today && patch.invitationDeadline !== campaign.invitationDeadline) {
      throw this.dateRefusal(
        'invitationDeadline',
        'DEADLINE_IN_PAST',
        'An invitation deadline cannot be in the past; clear it instead if the campaign has none',
      );
    }
    if (endsOn && patch.invitationDeadline > endsOn) {
      throw this.dateRefusal(
        'invitationDeadline',
        'DEADLINE_AFTER_END',
        'An invitation deadline must be on or before the day the campaign ends',
      );
    }
  }

  /**
   * A date rule that needs the stored row, refused in the shape a screen can act on.
   *
   * These are field refusals: the person fixes one by changing one date. A client finds the field to mark in
   * `issues`, the same key the validation pipe returns - and a refusal that carried only a code left the wizard
   * with nothing to say but its generic banner. That is exactly what happened on 2026-12-28 at 21:03Z: a draft
   * save answered `400 {code: DEADLINE_IN_PAST}` with no `issues`, the portal could not attribute it, and the
   * person saw «تعذر حفظ المسودة» over a form that was otherwise complete.
   *
   * The code stays where it was, for anything already reading it, and one WARN line names the code and the field
   * so the next refusal is identifiable from the container log alone: the request log records the status and
   * never the body, which is why that evening needed a reproduction to name the rule.
   */
  private dateRefusal(field: string, code: string, message: string) {
    writeLine(serviceName('zmarketeer-api'), 'WARN', 'campaign.date.refused', { code, field });
    return new BadRequestException({
      message: 'Validation failed',
      code,
      issues: [{ code, path: [field], message }],
    });
  }

  async update(ctx: BrandContext, id: string, patch: z.infer<typeof updateCampaignSchema>) {
    const [campaign] = await this.db
      .select()
      .from(schema.campaigns)
      .where(and(eq(schema.campaigns.id, id), eq(schema.campaigns.brandId, ctx.brandId)));
    if (!campaign) throw new NotFoundException('Campaign not found');
    if (campaign.status !== 'DRAFT') throw new ConflictException('Only draft campaigns can be edited');
    this.assertEditableDates(campaign, patch);
    const { branchIds, types, gift, branchSlots, ...fields } = patch;
    // The money columns are written as one decision, not as whatever the patch happened to carry: a
    // budget under a per-influencer model is the contradiction `create` already refuses, and a clearing
    // (an explicit null) has to move the model with it rather than leaving a model with no amount.
    const money = this.moneyAfter(campaign, patch);
    const updated = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(schema.campaigns)
        .set({ ...fields, ...money, updatedAt: new Date() })
        .where(eq(schema.campaigns.id, id))
        .returning();
      if (types !== undefined) {
        await tx.delete(schema.campaignTypes).where(eq(schema.campaignTypes.campaignId, id));
        if (types.length > 0) {
          await tx.insert(schema.campaignTypes).values(types.map((type) => ({ campaignId: id, type })));
        }
      }
      // Null and absent differ here for the same reason they do on the money columns: a gift removed is a
      // gift deleted, and a patch that never mentioned it leaves it alone.
      if (gift !== undefined) {
        await tx.delete(schema.campaignGifts).where(eq(schema.campaignGifts.campaignId, id));
        if (gift) await tx.insert(schema.campaignGifts).values({ campaignId: id, ...gift, currency: campaign.currency });
      }
      // The windows are replaced as a set: a patch that names them means "these are the hours", and one
      // that omits them leaves them alone, the same rule the gift follows.
      if (branchSlots !== undefined) {
        await tx.delete(schema.campaignBranchSlots).where(eq(schema.campaignBranchSlots.campaignId, id));
        if (branchSlots.length > 0) {
          await tx.insert(schema.campaignBranchSlots).values(branchSlots.map((slot) => ({ campaignId: id, ...slot })));
        }
      }
      return row;
    });
    if (branchIds) {
      const { branchIds: resolved } = await this.resolveCurrency(ctx, branchIds);
      await this.db.delete(schema.campaignBranches).where(eq(schema.campaignBranches.campaignId, id));
      await this.db.insert(schema.campaignBranches).values(resolved.map((branchId) => ({ campaignId: id, branchId })));
    }
    return updated;
  }

  /**
   * The money columns after this patch, read against the row it lands on.
   *
   * Omitted means untouched; an explicit null means the brand cleared it, and clearing the budget clears
   * the model with it, because a model with no amount is a decision nobody made. A gift campaign pays per
   * influencer and carries no amount or budget at all - the gift is the value.
   */
  private moneyAfter(
    campaign: typeof schema.campaigns.$inferSelect,
    patch: z.infer<typeof updateCampaignSchema>,
  ): { compensation: typeof campaign.compensation; paymentModel: typeof campaign.paymentModel; amountPerInfluencer: number | null; budget: number | null } {
    const compensation = patch.compensation ?? campaign.compensation;
    if (!offersCash(compensation)) {
      return { compensation, paymentModel: 'PER_INFLUENCER', amountPerInfluencer: null, budget: null };
    }
    const paymentModel =
      patch.paymentModel !== undefined
        ? patch.paymentModel
        : patch.budget === null
          ? null
          : patch.budget !== undefined
            ? 'CAMPAIGN_TOTAL'
            : campaign.paymentModel;
    const budget = paymentModel === 'PER_INFLUENCER' ? null : patch.budget !== undefined ? patch.budget : campaign.budget;
    const amountPerInfluencer =
      paymentModel === 'PER_INFLUENCER'
        ? patch.amountPerInfluencer !== undefined
          ? patch.amountPerInfluencer
          : campaign.amountPerInfluencer
        : null;
    return { compensation, paymentModel, amountPerInfluencer, budget };
  }

  /**
   * The gaps that stop a campaign being submitted, in the wizard's order.
   *
   * Submitting is what sends the invitations, so it is the one move that cannot be undone quietly: a
   * campaign that goes out with no budget or no period is a campaign people answer and then cannot be paid
   * for. Every gap comes back in one refusal - see `campaign-readiness.ts` for why, and for the rule that
   * keeps an item off the list until a screen can satisfy it.
   */
  private async assertReadyToSubmit(campaign: typeof schema.campaigns.$inferSelect) {
    const [branches] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.campaignBranches)
      .where(eq(schema.campaignBranches.campaignId, campaign.id));
    const missing = missingBeforeSubmit({
      name: campaign.name,
      startsOn: campaign.startsOn,
      endsOn: campaign.endsOn,
      branchCount: branches?.count ?? 0,
      compensation: campaign.compensation,
      paymentModel: campaign.paymentModel,
      budget: campaign.budget,
      amountPerInfluencer: campaign.amountPerInfluencer,
    });
    if (missing.length > 0) throw new ConflictException({ code: 'CAMPAIGN_NOT_READY', missing });
  }

  async transition(ctx: BrandContext, id: string, to: CampaignStatusValue) {
    const [campaign] = await this.db
      .select()
      .from(schema.campaigns)
      .where(and(eq(schema.campaigns.id, id), eq(schema.campaigns.brandId, ctx.brandId)));
    if (!campaign) throw new NotFoundException('Campaign not found');
    // Checked before the table so the refusal carries a reason a person can act on, rather than the
    // generic "cannot move" message. Going live is what paying buys; only the receipt approval path
    // activates a campaign, never the brand's own status call.
    if (campaign.status === 'DRAFT' && to === 'ACTIVE') {
      throw new ForbiddenException('A campaign goes live through payment, not by switching its status');
    }
    // Checked before the transition table so an incomplete draft is refused with the list of what it
    // needs, rather than a state-machine message about a move it was entitled to make.
    if (to === 'COLLECTING_RESPONSES') await this.assertReadyToSubmit(campaign);
    assertCampaignTransition(campaign.status, to);
    // A resume is not a launch. PAUSED is reachable only from ACTIVE, so a campaign in that state has already begun;
    // holding it to the start-day check would make pausing a one-way door, which the console's own confirm dialog
    // says it is. Every first transition to ACTIVE still meets the check exactly as before.
    if (to === 'ACTIVE' && campaign.status !== 'PAUSED') await this.assertStartNotPassed(campaign);
    const organizationId = await this.organizationOf(ctx.brandId);
    // One transaction: closing a campaign and what goes back to the brand are one fact, so a failed
    // release rolls the close back instead of leaving a closed campaign with money unaccounted for.
    const staged: StagedPush[] = [];
    const transitioned = await this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(schema.campaigns)
        .set({ status: to, updatedAt: new Date() })
        .where(eq(schema.campaigns.id, id))
        .returning();
      await recordAudit(tx as unknown as Db, {
        scope: 'BRAND',
        organizationId,
        actorUserId: null,
        actorKind: 'SYSTEM',
        action: 'CAMPAIGN_STATUS_CHANGED',
        subjectKind: 'CAMPAIGN',
        subjectId: id,
        from: { status: campaign.status },
        to: { status: to },
        metadata: { brandId: ctx.brandId },
      });
      // Submitting is what sends the invitations: there is no platform review between a brand choosing
      // its influencers and those influencers hearing about it. Released in the same transaction as the
      // status, so a campaign that reads as collecting responses cannot be one whose invitations never
      // went out.
      if (to === 'COLLECTING_RESPONSES') {
        const released = await releaseQueuedInvitees(tx as unknown as Db, id, this.notifications);
        staged.push(...released.staged);
      }
      if (to === 'COMPLETED' || to === 'CANCELED') {
        await this.recordRelease(tx as unknown as Db, id, to === 'COMPLETED' ? 'BRAND_COMPLETED' : 'BRAND_CANCELED');
      }
      return updated;
    });
    // After the commit, never inside it: the invitation and its journal row are visible now, so the
    // delivery row has a notification to reference, and a submit that rolled back never rings a phone.
    await this.notifications.deliver(staged);
    // WORK.md item 25: the brand's followers at the two ends of the campaign, which is what the console's growth
    // block is the difference between. Outside the transaction because it is a provider read, and it never throws:
    // a social read must not undo a status change that has already committed.
    if (to === 'ACTIVE') await this.snapshots.capture(id, 'BEFORE');
    if (to === 'COMPLETED') await this.snapshots.capture(id, 'AFTER');
    return transitioned;
  }


  /**
   * A campaign cannot go live once its start day has begun where its branches are.
   *
   * An invitation expires at 00:00 on `starts_on` in the branch's zone, so a campaign launched after
   * that instant can never invite anyone: the brand would be holding a live campaign with no way to
   * fill it, and no way to move the date either, because a launched campaign cannot be edited. The
   * refusal happens here rather than in the invite call, where it would arrive too late to matter.
   */
  private async assertStartNotPassed(campaign: { id: string; startsOn: string | null; endsOn: string | null }) {
    if (!campaign.startsOn) return;
    const branches = await this.db
      .select({ countryCode: schema.branches.countryCode })
      .from(schema.campaignBranches)
      .innerJoin(schema.branches, eq(schema.branches.id, schema.campaignBranches.branchId))
      .where(eq(schema.campaignBranches.campaignId, campaign.id));
    const now = new Date();
    for (const branch of branches) {
      // A country the platform does not run in has no zone to compare against, and inventing one
      // would refuse a campaign on a guessed clock.
      if (!branch.countryCode || !(branch.countryCode in COUNTRY_TIMEZONE)) continue;
      // A campaign that is already over has a more specific refusal waiting for it further down the
      // launch path, and that one names the real problem. This check speaks only for a campaign that
      // has not finished yet, so the two never argue about which answer the caller gets.
      if (campaign.endsOn && endOfDayOn(branch.countryCode, campaign.endsOn).getTime() < now.getTime()) continue;
      const campaignStart = startOfDayOn(branch.countryCode, campaign.startsOn);
      // Compared as days, for the reason the invitation guard is: a campaign's first instant can be behind the
      // clock while its day has not begun (22:00Z for a Cairo morning), and a campaign starting tomorrow would
      // then be refused as if it had started. Going live needs a day that has not begun, which is today's day
      // or later - so the refusal is `startsOn` before today, not `first instant <= now`.
      if (campaignStart.getTime() < startOfTodayOn(branch.countryCode, now).getTime()) {
        throw new BadRequestException({
          code: 'CAMPAIGN_START_HAS_PASSED',
          message: 'The campaign cannot go live: its start day has already passed, so no invitation to it could be sent',
          campaignStart,
          startsOn: campaign.startsOn,
        });
      }
    }
  }

  /**
   * Closes the campaigns whose end date has passed, through the same path a person's close takes.
   *
   * Nothing that returns a brand's money should depend on somebody remembering. This runs the release the
   * manual close runs - one implementation, not a second one that drifts - and it is safe to run as often as
   * anybody likes:
   *
   * - A campaign already closed or canceled is not picked up, because the update only matches a live status
   *   and a row that has moved returns nothing.
   * - The release itself refuses to release twice: `release()` answers ALREADY_RELEASED for a campaign that
   *   already has its release row, so a second run cannot credit the brand's wallet again.
   * - A campaign whose end date passed before this job ever ran is picked up on the first run: the filter is
   *   `ends_on < today`, not `ends_on = today`, so nothing waits for a run that never happened.
   *
   * The comparison is strict on purpose. A campaign is still running on its own end date, so one ending today
   * closes on the night after - closing it on the day itself would end it early. Read this before treating a
   * campaign that ended today as one the job missed.
   */
  async closeDueCampaigns(now = new Date()): Promise<{ closed: string[]; failed: { id: string; error: string }[] }> {
    // `endsOn` is a calendar day in the operating zone, so the day it is compared against comes from that same
    // calendar. Read in UTC it was up to two hours behind between midnight and two in the morning, and a campaign
    // that ended yesterday waited those two hours before closing and returning the brand's unspent money.
    // Compare against the same source that produced the value: a calendar day beside a calendar day.
    const today = todayInOperatingZone(now);
    const due = await this.db
      .select({ id: schema.campaigns.id, status: schema.campaigns.status, endsOn: schema.campaigns.endsOn, brandId: schema.campaigns.brandId })
      .from(schema.campaigns)
      .where(
        and(
          inArray(schema.campaigns.status, ['ACTIVE', 'PAUSED']),
          isNotNull(schema.campaigns.endsOn),
          sql`${schema.campaigns.endsOn} < ${today}::date`,
        ),
      );
    const closed: string[] = [];
    const failed: { id: string; error: string }[] = [];
    for (const campaign of due) {
      try {
        // Read outside the transaction on purpose: a second query on the same pool connection while a
        // transaction holds it waits for itself. This is also what the manual close does.
        const organizationId = await this.organizationOf(campaign.brandId);
        const moved = await this.db.transaction(async (tx) => {
          const [updated] = await tx
            .update(schema.campaigns)
            .set({ status: 'COMPLETED', updatedAt: new Date() })
            .where(and(eq(schema.campaigns.id, campaign.id), inArray(schema.campaigns.status, ['ACTIVE', 'PAUSED'])))
            .returning({ id: schema.campaigns.id, brandId: schema.campaigns.brandId });
          // Somebody closed it between the read and this write: nothing to do, and nothing to release twice.
          if (!updated) return false;
          await recordAudit(tx as unknown as Db, {
            scope: 'BRAND',
            organizationId,
            actorUserId: null,
            actorKind: 'SYSTEM',
            action: 'CAMPAIGN_STATUS_CHANGED',
            subjectKind: 'CAMPAIGN',
            subjectId: campaign.id,
            from: { status: campaign.status },
            to: { status: 'COMPLETED' },
            metadata: { brandId: campaign.brandId, reason: 'END_DATE_PASSED', endsOn: campaign.endsOn },
          });
          await this.recordRelease(tx as unknown as Db, campaign.id, 'SYSTEM_COMPLETED');
          return true;
        });
        if (moved) closed.push(campaign.id);
      } catch (error) {
        // One campaign that cannot close does not stop the others: the rest still get their money back, and
        // the failure is named rather than swallowed.
        failed.push({ id: campaign.id, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return { closed, failed };
  }

  /**
   * Closes the late additions of a closed campaign that nobody paid for.
   *
   * A top-up still waiting for review is rejected first, with the reason written on it, because an approval of a
   * payment whose participants are no longer payable would charge for nothing. Rows already completed are not
   * touched: they were paid for and have settlements, and the normal close handles them.
   *
   * Runs on every close, not only a cancellation. A campaign that completes with a late row still ACCEPTED and
   * unpaid leaves that row dangling exactly as a cancellation would, and it can never be paid afterwards: the
   * approval of a top-up requires a campaign that is running or awaiting payment. Closing it here is what keeps
   * the promise that a closed campaign has no agreed row nobody settled.
   */
  private async cancelUnpaidLateAdditions(tx: Db, campaignId: string, closedPath: 'BRAND_COMPLETED' | 'ADMIN_COMPLETED' | 'SYSTEM_COMPLETED' | 'BRAND_CANCELED' | 'ADMIN_CANCELED') {
    const cancelled = closedPath === 'BRAND_CANCELED' || closedPath === 'ADMIN_CANCELED';
    const note = cancelled ? 'الحملة أُلغيت قبل مراجعة هذه الدفعة' : 'أُغلقت الحملة قبل مراجعة هذه الدفعة';
    const reason = cancelled ? 'CAMPAIGN_CANCELED_BEFORE_TOPUP_PAID' : 'CAMPAIGN_COMPLETED_BEFORE_TOPUP_PAID';
    const rows = await tx
      .select()
      .from(schema.invitations)
      .where(
        and(
          eq(schema.invitations.campaignId, campaignId),
          eq(schema.invitations.lateAddition, true),
          eq(schema.invitations.status, 'ACCEPTED'),
        ),
      );
    if (rows.length === 0) return;
    const waiting = await tx
      .select({ id: schema.campaignPayments.id })
      .from(schema.campaignPayments)
      .where(
        and(
          eq(schema.campaignPayments.campaignId, campaignId),
          eq(schema.campaignPayments.kind, 'TOPUP'),
          eq(schema.campaignPayments.status, 'SUBMITTED'),
        ),
      );
    for (const payment of waiting) {
      await tx
        .update(schema.campaignPayments)
        .set({ status: 'REJECTED', reviewedAt: new Date(), reviewNote: note })
        .where(eq(schema.campaignPayments.id, payment.id));
      await recordAudit(tx, {
        scope: 'PLATFORM',
        actorUserId: null,
        actorKind: 'SYSTEM',
        action: 'PAYMENT_REJECTED',
        subjectKind: 'CAMPAIGN_PAYMENT',
        subjectId: payment.id,
        from: { paymentStatus: 'SUBMITTED' },
        to: { paymentStatus: 'REJECTED' },
        metadata: { campaignId, kind: 'TOPUP', reason: closedPath },
      });
    }
    for (const row of rows) {
      await tx
        .update(schema.invitations)
        .set({ status: 'CANCELED', topupPaymentId: null, updatedAt: new Date() })
        .where(and(eq(schema.invitations.id, row.id), eq(schema.invitations.status, 'ACCEPTED')));
      await recordAudit(tx, {
        scope: 'PLATFORM',
        actorUserId: null,
        actorKind: 'SYSTEM',
        action: 'INVITATION_CANCELED',
        subjectKind: 'INVITATION',
        subjectId: row.id,
        from: { status: 'ACCEPTED' },
        to: { status: 'CANCELED' },
        metadata: { campaignId, reason },
      });
    }
  }

  /**
   * The release row at close, inside the closing transaction, with its audit row. Every campaign that
   * closes goes through here, and the answer is always written down: a release, or the reason there is
   * none (nothing was ever paid in, or the payment predates the stored budget).
   */
  private async recordRelease(tx: Db, campaignId: string, closedPath: 'BRAND_COMPLETED' | 'ADMIN_COMPLETED' | 'SYSTEM_COMPLETED' | 'BRAND_CANCELED' | 'ADMIN_CANCELED') {
    // A campaign that closes owes nothing for a participant who was added late and never paid for: no money moved
    // and no settlement exists. The agreed row is closed here, in the transaction that closes the campaign, so it
    // does not sit ACCEPTED on a closed campaign for someone to ask about later. Every path that closes a campaign
    // comes through here, which is why this is not limited to a cancellation.
    await this.cancelUnpaidLateAdditions(tx, campaignId, closedPath);
    // Her statement freezes here, in the transaction that closes the campaign, so the document a brand files and
    // the ledger it came from stop moving together. Written before the release because a close that finds the
    // release already done still owes the snapshot, and idempotent because a close can be reached twice.
    await this.settlements.freezeStatements(tx as unknown as Db, campaignId);
    // What a voided settlement on this campaign already gave back, so the release does not hand the same
    // money over twice.
    const returned = await this.brandLedger.returnedForCampaign(tx as never, campaignId);
    const result = await this.settlements.release(tx, campaignId, closedPath, returned);
    if (result.kind === 'ALREADY_RELEASED') return;
    if (result.kind === 'RELEASED') {
      const { row } = result;
      await recordAudit(tx, {
        scope: 'PLATFORM',
        actorUserId: null,
        actorKind: 'SYSTEM',
        action: 'CAMPAIGN_RELEASE_RECORDED',
        subjectKind: 'CAMPAIGN',
        subjectId: campaignId,
        from: { budget: row.budget, feePaid: row.feePaid },
        to: { released: row.released, unusedBudget: row.unusedBudget, feeDifference: row.feeDifference, currency: row.currency },
        metadata: { settled: row.settled, feeOnSettled: row.feeOnSettled, feeRateBp: row.feeRateBp, accruedAtClose: row.accruedAtClose, paymentId: row.paymentId, closedPath, vatDifference: row.vatDifference, returned: row.returned },
      });
      // The wallet learns about the money in the same transaction the campaign closes in. The amount is the
      // release row's own `released`, so the wallet and the row that explains it can never disagree.
      const [campaign] = await tx
        .select({ brandId: schema.campaigns.brandId })
        .from(schema.campaigns)
        .where(eq(schema.campaigns.id, campaignId));
      if (campaign) {
        await this.brandLedger.creditRelease(tx as never, {
          brandId: campaign.brandId,
          currency: row.currency,
          amount: row.released,
          campaignId,
          paymentId: row.paymentId,
          reason: 'إغلاق الحملة: إرجاع ما لم يُصرف من ميزانيتها',
        });
      }
      return;
    }
    if (result.kind === 'GIFT_PAYMENT') {
      await recordAudit(tx, {
        scope: 'PLATFORM',
        actorUserId: null,
        actorKind: 'SYSTEM',
        action: 'CAMPAIGN_RELEASE_SKIPPED',
        subjectKind: 'CAMPAIGN',
        subjectId: campaignId,
        from: {},
        to: {
          code: 'PAYMENT_IS_A_GIFT',
          message:
            'No release row was written: this campaign was paid as a gift, so there is no budget to split into budget and fee. Nothing was released.',
          paymentId: result.paymentId,
        },
        metadata: { closedPath },
      });
      return;
    }
    if (result.kind === 'STORED_ZERO_COST') {
      await recordAudit(tx, {
        scope: 'PLATFORM',
        actorUserId: null,
        actorKind: 'SYSTEM',
        action: 'CAMPAIGN_RELEASE_SKIPPED',
        subjectKind: 'CAMPAIGN',
        subjectId: campaignId,
        from: {},
        to: {
          code: 'PAYMENT_STORED_COST_IS_ZERO',
          message:
            'No release row was written: this payment took money but records an influencer cost of zero, so nothing was spent on the row it stores and the split cannot be trusted. The campaign closed with no release; a person has to correct the payment before the money goes back.',
          paymentId: result.paymentId,
        },
        metadata: { closedPath },
      });
      return;
    }
    if (result.kind === 'AMBIGUOUS_ATTRIBUTION') {
      await recordAudit(tx, {
        scope: 'PLATFORM',
        actorUserId: null,
        actorKind: 'SYSTEM',
        action: 'CAMPAIGN_RELEASE_SKIPPED',
        subjectKind: 'CAMPAIGN',
        subjectId: campaignId,
        from: {},
        to: {
          code: 'PAYMENT_ATTRIBUTION_AMBIGUOUS',
          message:
            'No release row was written: a settlement on this campaign cannot be matched to exactly one approved payment, so the refund cannot be split without guessing. Nothing was released.',
        },
        metadata: { paymentId: result.paymentId, closedPath, unattributedRows: result.rows },
      });
      return;
    }
    if (result.kind === 'NO_BUDGET') {
      await recordAudit(tx, {
        scope: 'PLATFORM',
        actorUserId: null,
        actorKind: 'SYSTEM',
        action: 'CAMPAIGN_RELEASE_SKIPPED',
        subjectKind: 'CAMPAIGN',
        subjectId: campaignId,
        from: {},
        to: {
          code: 'PAYMENT_HAS_NO_STORED_BUDGET',
          message:
            'No release row was written: the approved payment predates the stored budget, so the amount paid in cannot be split into budget and fee without guessing. Nothing was released.',
        },
        metadata: { paymentId: result.paymentId, closedPath },
      });
    }
  }

  /** The platform's own way to move a campaign, used where a brand is not allowed to. */
  async adminTransition(id: string, to: CampaignStatusValue) {
    const [campaign] = await this.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, id));
    if (!campaign) throw new NotFoundException('Campaign not found');
    // The platform may force a draft live, which is an override and not a step a brand has: the
    // brand's own machine keeps activation behind approval and the receipt. Everything else goes
    // through the same table, so the two paths cannot drift apart.
    if (!(campaign.status === 'DRAFT' && to === 'ACTIVE')) assertCampaignTransition(campaign.status, to);
    // The platform's override reaches ACTIVE from a draft, so the start-day check belongs here too:
    // an override that lands a campaign past its own start is the same dead end by a different door.
    // A resume is not a launch. PAUSED is reachable only from ACTIVE, so a campaign in that state has already begun;
    // holding it to the start-day check would make pausing a one-way door, which the console's own confirm dialog
    // says it is. Every first transition to ACTIVE still meets the check exactly as before.
    if (to === 'ACTIVE' && campaign.status !== 'PAUSED') await this.assertStartNotPassed(campaign);
    // One transaction, because going live is three facts that must not disagree: the status, the visit
    // windows any branch was missing, and the invitations the queue has been holding. A branch that
    // prints visit hours it cannot turn into a window refuses the whole move rather than leaving a
    // live campaign with a calendar nobody can book.
    const staged: StagedPush[] = [];
    const { updated, derivedVisitWindows } = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(schema.campaigns)
        .set({ status: to, updatedAt: new Date() })
        .where(eq(schema.campaigns.id, id))
        .returning();
      const released = to === 'ACTIVE' ? await releaseQueuedInvitees(tx as unknown as Db, id, this.notifications) : null;
      if (released) staged.push(...released.staged);
      if (to === 'COMPLETED' || to === 'CANCELED') {
        await this.recordRelease(tx as unknown as Db, id, to === 'COMPLETED' ? 'ADMIN_COMPLETED' : 'ADMIN_CANCELED');
      }
      await recordAudit(tx as unknown as Db, {
        scope: 'PLATFORM',
        actorUserId: null,
        actorKind: 'SYSTEM',
        action: 'CAMPAIGN_STATUS_CHANGED',
        subjectKind: 'CAMPAIGN',
        subjectId: id,
        from: { status: campaign.status },
        to: { status: to },
        metadata: { brandId: campaign.brandId, by: 'PLATFORM' },
      });
      return { updated: row, derivedVisitWindows: released?.derivedVisitWindows ?? [] };
    });
    // The invitations are committed, so their pushes go out now; the status row below is written
    // outside a transaction and pushes itself.
    await this.notifications.deliver(staged);
    await this.notifications.emit(this.db, await campaignStatusChangedRows(this.db, id, to));
    // The windows publish derived come back with the campaign, so the brand sees the capacity it
    // created rather than meeting it later as a booking limit.
    return to === 'ACTIVE' ? { ...updated, derivedVisitWindows } : updated;
  }

  series(ctx: BrandContext, id: string, days = 30) {
    return this.metrics.series(ctx, id, days);
  }

  setInvitees(ctx: BrandContext, campaignId: string, input: z.infer<typeof inviteeSelectionSchema>) {
    return this.invitations.setInvitees(ctx, campaignId, input);
  }

  invitees(ctx: BrandContext, campaignId: string) {
    return this.invitations.invitees(ctx, campaignId);
  }

  invite(ctx: BrandContext, campaignId: string, input: z.infer<typeof inviteSchema>, actorUserId: string | null = null) {
    return this.invitations.invite(ctx, campaignId, input, actorUserId);
  }

  track(code: string) {
    return this.metrics.track(code);
  }

  checkIn(ctx: BrandContext, token: string, branchId?: string) {
    return this.visits.checkIn(ctx, token, branchId);
  }

  redeemCoupon(ctx: BrandContext, code: string) {
    return this.metrics.redeemCoupon(ctx, code);
  }

  bookVisit(invitationId: string, visitAt: Date, actorUserId: string | null = null) {
    return this.visits.bookVisit(invitationId, visitAt, actorUserId);
  }

  rejectPrice(ctx: BrandContext, campaignId: string, invitationId: string, actorUserId: string | null = null, note: string | null = null) {
    return this.invitations.rejectPrice(ctx, campaignId, invitationId, actorUserId, note);
  }

  proposePrice(invitationId: string, net: number, actorUserId: string | null = null) {
    return this.invitations.proposePrice(invitationId, net, actorUserId);
  }

  approvePrice(ctx: BrandContext, campaignId: string, invitationId: string, actorUserId: string | null = null) {
    return this.invitations.approvePrice(ctx, campaignId, invitationId, actorUserId);
  }

  acceptInvitation(invitationId: string, actorUserId: string | null = null) {
    return this.invitations.acceptInvitation(invitationId, actorUserId);
  }

  setInvitationStatus(invitationId: string, to: 'ACCEPTED' | 'DECLINED' | 'CANCELED' | 'COMPLETED', actorUserId: string | null = null) {
    return this.invitations.setInvitationStatus(invitationId, to, actorUserId);
  }
}

/**
 * The part of the notifications surface that releasing a queue needs. Structural rather than the
 * service class so one call does not add a module edge, and optional so the worker and the specs that
 * only read the rows keep working without a push path behind them.
 */
type InvitationNotifier = {
  stage(exec: Executor, rows: NotificationRow[]): Promise<StagedPush[]>;
};

export async function releaseQueuedInvitees(db: Db, campaignId: string, notify?: InvitationNotifier) {
  // Visit windows first: an invitation that can be accepted into a branch with no bookable slot is a
  // promise the campaign cannot keep. This runs before the queue for the same reason, and it runs even
  // when the queue is empty, because the derivation is about the branches rather than the invitees.
  const derivedVisitWindows = await ensureCampaignVisitWindows(db, campaignId);
  const [campaign] = await db.select().from(schema.campaigns).where(eq(schema.campaigns.id, campaignId));
  if (!campaign) return { created: 0, skipped: 0, derivedVisitWindows, staged: [] as StagedPush[] };
  const queued = await db
    .select()
    .from(schema.campaignInvitees)
    .where(eq(schema.campaignInvitees.campaignId, campaignId));
  if (queued.length === 0) return { created: 0, skipped: 0, derivedVisitWindows, staged: [] as StagedPush[] };

  if (!campaign.endsOn) {
    throw new ConflictException('The campaign has no end date, so a released invitation would have no deadline');
  }

  const unassigned = queued.filter((row) => !row.branchId).map((row) => row.influencerId);
  if (unassigned.length > 0) {
    throw new ConflictException(`These queued influencers have no branch: ${unassigned.join(', ')}`);
  }

  const branchIds = [...new Set(queued.map((row) => row.branchId as string))];
  const branchRows = await db
    .select({ id: schema.branches.id, countryCode: schema.branches.countryCode })
    .from(schema.branches)
    .where(inArray(schema.branches.id, branchIds));
  const expiry = new Map(branchRows.map((row) => [row.id, endOfDayOn(row.countryCode, campaign.endsOn as string)]));

  const now = Date.now();
  const expired = queued
    .filter((row) => (expiry.get(row.branchId as string)?.getTime() ?? 0) <= now)
    .map((row) => row.influencerId);
  if (expired.length > 0) {
    throw new ConflictException(`These queued influencers would be invited into a campaign that is already over: ${expired.join(', ')}`);
  }

  // The offer is HER rate, not the campaign's. Ahmed's answer on 2026-12-19: the invitation carries the price
  // she published on her profile, and the brand never types a per-person number. Two people in one campaign are
  // therefore offered two different amounts, and neither was chosen by the brand.
  //
  // A person who cannot be offered a real number is refused by name rather than invited with a blank one: no
  // rate set, or a rate in another currency. The refusal is per person - the rest of the queue still goes - and
  // the caller gets the list back so a screen can say who and why.
  const profiles = await db
    .select({
      id: schema.influencers.id,
      displayName: schema.influencers.displayName,
      ratePerCampaignNet: schema.influencers.ratePerCampaignNet,
      rateCurrency: schema.influencers.rateCurrency,
    })
    .from(schema.influencers)
    .where(inArray(schema.influencers.id, queued.map((row) => row.influencerId)));
  const byId = new Map(profiles.map((profile) => [profile.id, profile]));
  const refused: { influencerId: string; displayName: string | null; reason: 'NO_RATE' | 'RATE_CURRENCY_MISMATCH' }[] = [];
  const offerable: { row: (typeof queued)[number]; offerNet: number | null; offerSource: 'NONE' | 'POSTED_RATE' }[] = [];
  for (const row of queued) {
    // A campaign that pays in kind offers no money at all: the gift or the voucher is the value, and an
    // offer of 0 would read as a price.
    if (!offersCash(campaign.compensation)) {
      offerable.push({ row, offerNet: null, offerSource: 'NONE' as const });
      continue;
    }
    const profile = byId.get(row.influencerId);
    // The number the discovery card shows is this one - `ratePerCampaignNet` - so the offer reads exactly what a
    // brand saw. `hasRate` is not a gate here: it is a screen switch on her profile, and a person whose card
    // draws 70,000 EGP must not be refused an invitation for "no rate" while that number is on the card.
    if (!profile || profile.ratePerCampaignNet === null) {
      refused.push({ influencerId: row.influencerId, displayName: profile?.displayName ?? null, reason: 'NO_RATE' });
      continue;
    }
    // No conversion, no invented exchange rate: her rate is in a currency or it is not this campaign's.
    if (profile.rateCurrency !== campaign.currency) {
      refused.push({ influencerId: row.influencerId, displayName: profile.displayName, reason: 'RATE_CURRENCY_MISMATCH' });
      continue;
    }
    offerable.push({ row, offerNet: profile.ratePerCampaignNet, offerSource: 'POSTED_RATE' as const });
  }
  const inserted = offerable.length === 0
    ? []
    : await db
        .insert(schema.invitations)
        .values(
          offerable.map(({ row, offerNet, offerSource }) => ({
            campaignId,
            influencerId: row.influencerId,
            branchId: row.branchId,
            offerNet,
            offerSource,
            expiresAt: expiry.get(row.branchId as string) as Date,
          })),
        )
        .onConflictDoNothing()
        .returning();
  // The influencer is the only person who can answer an invitation, and until this call nobody told
  // her one existed. The journal row is written in the same transaction as the invitations, so a row
  // that says she was invited cannot outlive an invitation that failed to be written; the push waits
  // for the commit and travels back to the caller in `staged`.
  const staged =
    notify && inserted.length > 0
      ? await notify.stage(db, await invitationCreatedRows(db, inserted.map((row) => row.id)))
      : [];
  await db.delete(schema.campaignInvitees).where(eq(schema.campaignInvitees.campaignId, campaignId));
  return { created: inserted.length, skipped: queued.length - inserted.length, refused, derivedVisitWindows, staged };
}
