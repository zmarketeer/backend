import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, desc, eq, getTableColumns, gte, ilike, inArray, isNotNull, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { BrandContext } from '../../common/auth.types.js';
import { randomToken, readableCode } from '../../common/crypto.js';
import { COUNTRY_TIMEZONE, endOfDayOn, startOfDayOn, zonedVisitSlot, asHHMM } from '../../common/local-day.js';
import { closedVisitDayNames, deriveVisitWindows, hasOpenVisitHours } from '../brands/visit-windows.js';
import { withLate } from './lateness.js';
import { DB, schema, type Db } from '../../db/db.js';
import { campaignCompensation, campaignPaymentModel, campaignStatus, campaignTypeKey } from '../../db/schema/enums.js';
import { CountriesService } from '../countries/countries.service.js';
import { bandForFollowers, influencerCardColumns } from '../influencers/influencers.service.js';
import {
  assertAgreementTransition,
  assertCampaignTransition,
  assertExecutionTransition,
  OCCUPYING_EXECUTION,
  type CampaignStatusValue,
} from './state.js';
import { campaignStatusChangedRows, invitationAnsweredRows, invitationCreatedRows, priceApprovedRows, priceProposedRows } from '../notifications/emitters.js';
import { ChatService } from '../chat/chat.service.js';
import { SettlementsService } from './settlements.service.js';
import { BrandLedgerService } from '../wallet/brand-ledger.service.js';
import { NotificationsService, type Executor, type NotificationRow, type StagedPush } from '../notifications/notifications.service.js';
import { appUrl } from '../platform/app-urls.js';
import { SettingsService } from '../platform/settings.service.js';
import { MailService } from '../../mail/mail.service.js';
import { recordAudit } from '../platform/audit.service.js';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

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

export const createCampaignSchema = z
  .object({
    name: z.string().min(1),
    brief: z.string().max(5000).optional(),
    landingUrl: z.string().url().optional(),
    startsOn: isoDate,
    endsOn: isoDate,
    /**
     * The last day an invitation is accepted. Optional because a campaign written before the field existed
     * has none; when it is given it must fall on or before the campaign's own end, because a deadline that
     * outlives the campaign can only ever expire invitations for work that is already over.
     */
    invitationDeadline: isoDate.optional(),
    /** What the campaign asks for. Copied onto every invitation it sends. */
    deliverables: z
      .array(
        z.object({
          key: z.string().trim().min(1).max(60),
          platform: z.string().trim().min(1).max(30),
          format: z.string().trim().min(1).max(30),
          quantity: z.number().int().min(1).max(20).default(1),
        }),
      )
      .min(1)
      .max(20)
      .optional(),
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
  })
  .refine((v) => v.startsOn <= v.endsOn, { message: 'endsOn must be on or after startsOn' })
  // The deadline is checked against the campaign's own end, not against today: a campaign created for a
  // season can legitimately set its deadline weeks ahead, and refusing a past-looking date here would stop
  // a brand from backfilling a campaign that already ran.
  .refine((v) => v.invitationDeadline === undefined || v.invitationDeadline <= v.endsOn, {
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
    // A gift campaign pays in gifts and offers no amount, so a per-influencer amount or a budget would be
    // money the campaign does not have. It is still per influencer: that is what the fixed fee multiplies.
    if (v.compensation === 'GIFT') {
      if (v.paymentModel !== undefined && v.paymentModel !== 'PER_INFLUENCER') {
        ctx.addIssue({ code: 'custom', path: ['paymentModel'], message: 'A gift campaign pays per influencer, not a campaign total' });
      }
      if (v.amountPerInfluencer !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['amountPerInfluencer'], message: 'A gift campaign offers no amount: the gift is the value' });
      }
      if (v.budget !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['budget'], message: 'A gift campaign has no budget' });
      }
    }
  });

export const updateCampaignSchema = z.object({
  name: z.string().min(1).optional(),
  brief: z.string().max(5000).optional(),
  landingUrl: z.string().url().optional(),
  startsOn: isoDate.optional(),
  endsOn: isoDate.optional(),
  budget: z.number().int().min(0).optional(),
  branchIds: z.array(z.string().uuid()).min(1).optional(),
});

export const inviteeSelectionSchema = z.object({
  // The same ceiling the invitation endpoint enforces, so a brand cannot build a selection it cannot
  // then send: one limit, and the stricter of the two numbers.
  invitees: z
    .array(z.object({ influencerId: z.string().uuid(), branchId: z.string().uuid().optional() }))
    .max(100),
});

export const inviteSchema = z.object({
  influencerIds: z.array(z.string().uuid()).min(1).max(100).optional(),
  /**
   * What this invitation asks her for. Left out, the invitation carries no list and the coverage's own key
   * stays the answer, which is how every invitation written before the field behaved. Given, every coverage
   * has to answer one of these keys.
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
    .min(1)
    .max(20)
    .optional(),
  // A saved group. Its members are resolved on the server: availability is a write-time fact, and the
  // branch, window and start-day rules would otherwise have to be rebuilt in every client.
  groupId: z.string().uuid().optional(),
  branchId: z.string().uuid().optional(),
  offerNet: z.number().int().min(0).optional(),
  // Hours, not days, and never more than 48 of them: an invitation is a short window, and a window a
  // brand can stretch to two months is one an influencer can accept into a campaign that already began.
  // Left out, the window is whatever the platform setting says it is, so the console's number is the
  // one that reaches the invitation instead of a second default living here.
  expiresInHours: z.number().int().min(1).max(48).optional(),
  // Adding to a campaign whose cost is already fixed, or that is running. The invitation goes out, but the
  // agreement is not final until a top-up payment covers it and the platform approves that payment (#329).
  // Without this flag the campaign's cost-fixed refusal below is exactly what it was.
  lateAddition: z.boolean().optional(),
}).refine((value) => Boolean(value.influencerIds) !== Boolean(value.groupId), {
  message: 'Send either influencerIds or groupId, not both',
});

const day = () => new Date().toISOString().slice(0, 10);

/**
 * Split the two mistakes that used to share one sentence.
 *
 * "Some influencers are unknown or hidden" was the same refusal for an id that names nobody and for a
 * person who exists but is not available to this brand. They are different answers: the first is a caller
 * holding a wrong id - which happens easily, because `/v1/auth/me` returns the *user* id while an invitee
 * list wants the *influencer* row id, and both are uuids for the same person - and the second is a
 * permission answer the caller can do nothing about. Naming the offending ids means whoever reads the 400
 * sees immediately that the uuid they hold is not a person.
 */
export async function assertInfluencersInvitables(
  db: Db,
  influencerIds: string[],
  campaignCountryCode?: string | null,
): Promise<void> {
  if (influencerIds.length === 0) return;
  const found = await db
    .select({
      id: schema.influencers.id,
      approvalStatus: schema.influencers.approvalStatus,
      isVisible: schema.influencers.isVisible,
      countryCode: schema.influencers.countryCode,
    })
    .from(schema.influencers)
    .where(inArray(schema.influencers.id, influencerIds));
  const known = new Map(found.map((row) => [row.id, row]));
  const unknown = influencerIds.filter((id) => !known.has(id));
  if (unknown.length > 0) {
    throw new BadRequestException({
      code: 'INFLUENCERS_UNKNOWN',
      message: `These ids do not belong to an influencer: ${unknown.join(', ')}. An influencer id is not a user id; take it from the influencer list, not from /v1/auth/me`,
      influencerIds: unknown,
    });
  }
  const unavailable = influencerIds.filter((id) => {
    const row = known.get(id);
    return !row || row.approvalStatus !== 'APPROVED' || !row.isVisible;
  });
  if (unavailable.length > 0) {
    throw new BadRequestException({
      code: 'INFLUENCERS_NOT_AVAILABLE',
      message: `These influencers exist but are not available to invite: ${unavailable.join(', ')}`,
      influencerIds: unavailable,
    });
  }
  // A campaign is priced, paid and reported in one country, so an influencer who works in another one is
  // wrong for it in a way that only surfaces at the settlement. An influencer with no country on file is
  // not refused here: unknown is not the same as wrong, and refusing her would be this check inventing a
  // fact. The portal scopes its list by country too, but a client that does not filter must not be able
  // to build a campaign whose money and reach belong to two countries.
  if (campaignCountryCode) {
    const wrongCountry = influencerIds.filter((id) => {
      const row = known.get(id);
      return !!row?.countryCode && row.countryCode !== campaignCountryCode;
    });
    if (wrongCountry.length > 0) {
      throw new BadRequestException({
        code: 'INFLUENCERS_WRONG_COUNTRY',
        message: `These influencers do not work in this campaign's country (${campaignCountryCode}): ${wrongCountry.join(', ')}`,
        influencerIds: wrongCountry,
        countryCode: campaignCountryCode,
      });
    }
  }
}

/** The one country a campaign's branches name, or null when they name none. */
export async function campaignCountryCode(db: Db, campaignId: string): Promise<string | null> {
  const rows = await db
    .select({ countryCode: schema.branches.countryCode })
    .from(schema.campaignBranches)
    .innerJoin(schema.branches, eq(schema.branches.id, schema.campaignBranches.branchId))
    .where(eq(schema.campaignBranches.campaignId, campaignId));
  const codes = [...new Set(rows.map((row) => row.countryCode).filter((code): code is string => !!code))];
  return codes.length === 1 ? codes[0] : null;
}

@Injectable()
export class CampaignsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly countries: CountriesService,
    private readonly notifications: NotificationsService,
    private readonly mail: MailService,
    private readonly settings: SettingsService,
    private readonly chat: ChatService,
    private readonly settlements: SettlementsService,
    private readonly brandLedger: BrandLedgerService,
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
    const { currency, branchIds } = await this.resolveCurrency(ctx, input.branchIds);
    // A caller that names no payment model still has to mean something: a budget means the campaign pays
    // a total, and no budget means it offers no money. Every row that existed before the column was
    // backfilled to CAMPAIGN_TOTAL for the same reason.
    const compensation = input.compensation ?? 'CASH';
    const paymentModel =
      compensation === 'GIFT'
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
        })
        .returning();
      await tx.insert(schema.campaignBranches).values(branchIds.map((branchId) => ({ campaignId: campaign.id, branchId })));
      if (input.types.length > 0) {
        await tx.insert(schema.campaignTypes).values(input.types.map((type) => ({ campaignId: campaign.id, type })));
      }
      if (input.gift) {
        // The gift's currency is the campaign's own, read from its branches, not anything the caller sent.
        await tx.insert(schema.campaignGifts).values({ campaignId: campaign.id, ...input.gift, currency });
      }
      return { ...campaign, branchIds, types: input.types, gift: input.gift ?? null };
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
  list(ctx: BrandContext, status?: CampaignStatusValue) {
    const where = status
      ? and(eq(schema.campaigns.brandId, ctx.brandId), eq(schema.campaigns.status, status))
      : eq(schema.campaigns.brandId, ctx.brandId);
    return this.db
      .select(campaignListColumns)
      .from(schema.campaigns)
      .leftJoin(schema.invitations, eq(schema.invitations.campaignId, schema.campaigns.id))
      .where(where)
      .groupBy(schema.campaigns.id)
      .orderBy(desc(schema.campaigns.createdAt));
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
    return { items, total: count, limit: pageSize, page: input.page };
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

  async detail(ctx: BrandContext, id: string) {
    const [campaign] = await this.db
      .select()
      .from(schema.campaigns)
      .where(and(eq(schema.campaigns.id, id), eq(schema.campaigns.brandId, ctx.brandId)));
    if (!campaign) throw new NotFoundException('Campaign not found');
    const invitations = await this.db
      .select({
        id: schema.invitations.id,
        influencerId: schema.invitations.influencerId,
        influencerName: schema.influencers.displayName,
        status: schema.invitations.status,
        executionStatus: schema.invitations.executionStatus,
        offerNet: schema.invitations.offerNet,
        // What she asked for instead, so the brand's row can show the number it is being asked to
        // approve rather than only the state it is in.
        proposedNet: schema.invitations.proposedNet,
        proposedAt: schema.invitations.proposedAt,
        // When the brand approved her counter-offer. It is what makes the settled figure proposedNet
        // rather than offerNet, so a screen that sums money needs it in the payload instead of
        // inferring it from the status.
        priceApprovedAt: schema.invitations.priceApprovedAt,
        visitAt: schema.invitations.visitAt,
        branchId: schema.invitations.branchId,
        // The branch's country decides which day the visit belonged to, so lateness is read in
        // the branch's own timezone rather than the server's.
        countryCode: schema.branches.countryCode,
      })
      .from(schema.invitations)
      .innerJoin(schema.influencers, eq(schema.influencers.id, schema.invitations.influencerId))
      .leftJoin(schema.branches, eq(schema.branches.id, schema.invitations.branchId))
      .where(eq(schema.invitations.campaignId, id));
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
    return {
      ...campaign,
      branchIds: branches.map((row) => row.id),
      invitations: withLate(invitations, (await this.settings.get('visits')).noShowGraceHours).map((invitation) => ({ ...invitation, myRating: byInfluencer.get(invitation.influencerId) ?? null })),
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

  async update(ctx: BrandContext, id: string, patch: z.infer<typeof updateCampaignSchema>) {
    const [campaign] = await this.db
      .select()
      .from(schema.campaigns)
      .where(and(eq(schema.campaigns.id, id), eq(schema.campaigns.brandId, ctx.brandId)));
    if (!campaign) throw new NotFoundException('Campaign not found');
    if (campaign.status !== 'DRAFT') throw new ConflictException('Only draft campaigns can be edited');
    const { branchIds, ...fields } = patch;
    const [updated] = await this.db
      .update(schema.campaigns)
      .set({ ...fields, updatedAt: new Date() })
      .where(eq(schema.campaigns.id, id))
      .returning();
    if (branchIds) {
      const { branchIds: resolved } = await this.resolveCurrency(ctx, branchIds);
      await this.db.delete(schema.campaignBranches).where(eq(schema.campaignBranches.campaignId, id));
      await this.db.insert(schema.campaignBranches).values(resolved.map((branchId) => ({ campaignId: id, branchId })));
    }
    return updated;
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
    assertCampaignTransition(campaign.status, to);
    if (to === 'ACTIVE') await this.assertStartNotPassed(campaign);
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
    await this.notifications.push(staged);
    return transitioned;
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
   * - A campaign whose end date passed before this job ever ran is picked up on the first run, because the
   *   filter is "ends on or before today", not "ended today".
   */
  async closeDueCampaigns(now = new Date()): Promise<{ closed: string[]; failed: { id: string; error: string }[] }> {
    const today = now.toISOString().slice(0, 10);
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
      if (campaignStart.getTime() <= now.getTime()) {
        throw new BadRequestException({
          code: 'CAMPAIGN_START_HAS_PASSED',
          message: 'The campaign cannot go live: its start day has already begun, so no invitation to it could be sent',
          campaignStart,
          startsOn: campaign.startsOn,
        });
      }
    }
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
    if (to === 'ACTIVE') await this.assertStartNotPassed(campaign);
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
    await this.notifications.push(staged);
    await this.notifications.emit(this.db, await campaignStatusChangedRows(this.db, id, to));
    // The windows publish derived come back with the campaign, so the brand sees the capacity it
    // created rather than meeting it later as a booking limit.
    return to === 'ACTIVE' ? { ...updated, derivedVisitWindows } : updated;
  }

  /**
   * The campaign's daily figures, one row per day that has a reading. Nothing is filled in for a day
   * with no row: an empty chart is honest, a flat zero line is not.
   */
  async series(ctx: BrandContext, id: string, days = 30) {
    const [campaign] = await this.db
      .select()
      .from(schema.campaigns)
      .where(and(eq(schema.campaigns.id, id), eq(schema.campaigns.brandId, ctx.brandId)));
    if (!campaign) throw new NotFoundException('Campaign not found');

    const from = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    const rows = await this.db
      .select()
      .from(schema.campaignDailyMetrics)
      .where(and(eq(schema.campaignDailyMetrics.campaignId, id), gte(schema.campaignDailyMetrics.day, from)))
      .orderBy(asc(schema.campaignDailyMetrics.day));

    const totals = rows.reduce(
      (acc, row) => ({
        reach: acc.reach + row.reach,
        clicks: acc.clicks + row.clicks,
        couponRedemptions: acc.couponRedemptions + row.couponRedemptions,
        visits: acc.visits + row.visits,
      }),
      { reach: 0, clicks: 0, couponRedemptions: 0, visits: 0 },
    );
    // Impressions and likes are reported per platform, so they are summed over the days that carry
    // a reading. A window where nobody reported them totals null, never zero.
    const sumReported = (pick: (row: typeof rows[number]) => number | null) => {
      const values = rows.map(pick).filter((value): value is number => value !== null);
      return values.length ? values.reduce((a, b) => a + b, 0) : null;
    };
    const reportedImpressions = sumReported((row) => row.impressions);
    const reportedLikes = sumReported((row) => row.likes);

    // A figure nobody read says so in words. A blank invites a zero to be assumed, and a zero is a
    // reading: it says the audience was shown the post and did not act. These two come from the
    // platform collectors, which are not running yet, so the note names that instead of the absence.
    const metricsNote = (() => {
      const impressionsMissing = reportedImpressions === null;
      const likesMissing = reportedLikes === null;
      if (!impressionsMissing && !likesMissing) return null;
      const subject =
        impressionsMissing && likesMissing
          ? 'لم يُقس الظهور ولا الإعجابات بعد'
          : impressionsMissing
            ? 'لم يُقس الظهور بعد'
            : 'لم تُقس الإعجابات بعد';
      return `${subject}: أرقامها تأتي من جمع بيانات المنصات، ولم يبدأ تشغيله، فلا نعرضها صفرًا.`;
    })();

    // The reach the window before this one carried, so a KPI can print a change instead of a bare
    // number. Counted the same way and over the same length, and null when that window has no day at
    // all: a period nobody measured is not a period of zero reach.
    const previousFrom = new Date(Date.now() - days * 2 * 86_400_000).toISOString().slice(0, 10);
    const [previous] = await this.db
      .select({ reach: sql<number>`coalesce(sum(${schema.campaignDailyMetrics.reach}), 0)::int`, days: sql<number>`count(*)::int` })
      .from(schema.campaignDailyMetrics)
      .where(and(eq(schema.campaignDailyMetrics.campaignId, id), gte(schema.campaignDailyMetrics.day, previousFrom), sql`${schema.campaignDailyMetrics.day} < ${from}`));

    return {
      campaignId: id,
      currency: campaign.currency,
      windowDays: days,
      previousReach: previous && previous.days > 0 ? previous.reach : null,
      days: rows.map((row) => ({
        day: row.day,
        reach: row.reach,
        clicks: row.clicks,
        couponRedemptions: row.couponRedemptions,
        visits: row.visits,
        impressions: row.impressions,
        likes: row.likes,
      })),
      // Summed over distinct campaign days, so the total is the campaign's own reach, never a sum
      // of overlapping campaigns.
      // Why the two platform figures are absent, in words, when nothing read them. Null once a
      // reading exists, because then the number is the whole statement.
      metricsNote,
      totals: rows.length ? { ...totals, impressions: reportedImpressions, likes: reportedLikes } : null,
    };
  }

  /**
   * The wizard's step-3 selection, held until the campaign goes live.
   *
   * A campaign with one branch derives that branch and the screen shows no branch control; a campaign
   * that spans branches needs the branch for every selected influencer, because an invitation has to
   * name where the person turns up and picking one here would be the guess that rule exists to stop.
   */
  async setInvitees(ctx: BrandContext, campaignId: string, input: z.infer<typeof inviteeSelectionSchema>) {
    const [campaign] = await this.db
      .select()
      .from(schema.campaigns)
      .where(and(eq(schema.campaigns.id, campaignId), eq(schema.campaigns.brandId, ctx.brandId)));
    if (!campaign) throw new NotFoundException('Campaign not found');
    if (campaign.status === 'ACTIVE') {
      throw new ConflictException('An active campaign takes invitations, not a queued selection');
    }

    const campaignBranches = await this.db
      .select({ id: schema.campaignBranches.branchId })
      .from(schema.campaignBranches)
      .where(eq(schema.campaignBranches.campaignId, campaignId));
    if (campaignBranches.length === 0) {
      throw new BadRequestException('Campaign has no branches, so there is nowhere to send the influencer');
    }

    const influencerIds = [...new Set(input.invitees.map((row) => row.influencerId))];
    if (influencerIds.length > 0) {
      await assertInfluencersInvitables(this.db, influencerIds, await campaignCountryCode(this.db, campaignId));
    }

    const single = campaignBranches.length === 1 ? campaignBranches[0].id : null;
    const rows = input.invitees.map((row) => {
      const branchId = single ?? row.branchId ?? null;
      if (!branchId) throw new BadRequestException('A campaign with several branches needs the branch for every selected influencer');
      if (!campaignBranches.some((branch) => branch.id === branchId)) {
        throw new BadRequestException('The branch is not one of the campaign branches');
      }
      return { campaignId, influencerId: row.influencerId, branchId };
    });

    await this.db.transaction(async (tx) => {
      await tx.delete(schema.campaignInvitees).where(eq(schema.campaignInvitees.campaignId, campaignId));
      if (rows.length > 0) await tx.insert(schema.campaignInvitees).values(rows).onConflictDoNothing();
    });
    return this.invitees(ctx, campaignId);
  }

  /**
   * The queued selection, drawn as the cards the picker shows.
   *
   * The projection is the one discovery uses, so an influencer looks the same in the campaign wizard as
   * she does in the list she was found in, and there is no second version of a card to keep in step.
   * Readable in every campaign state: reviewing the selection before submitting is the point of it.
   */
  async invitees(ctx: BrandContext, campaignId: string) {
    const [campaign] = await this.db
      .select({ id: schema.campaigns.id })
      .from(schema.campaigns)
      .where(and(eq(schema.campaigns.id, campaignId), eq(schema.campaigns.brandId, ctx.brandId)));
    if (!campaign) throw new NotFoundException('Campaign not found');
    const rows = await this.db
      .select({
        influencerId: schema.campaignInvitees.influencerId,
        branchId: schema.campaignInvitees.branchId,
        ...influencerCardColumns,
      })
      .from(schema.campaignInvitees)
      .innerJoin(schema.influencers, eq(schema.influencers.id, schema.campaignInvitees.influencerId))
      .where(eq(schema.campaignInvitees.campaignId, campaignId))
      .orderBy(asc(schema.campaignInvitees.createdAt), asc(schema.campaignInvitees.influencerId));
    // The band comes from the configured bands rather than from a number the client would have to know
    // how to read, and it is the same function discovery uses.
    const bands = await this.settings.get('followerBands');
    const items = rows.map((row) => ({ ...row, band: bandForFollowers(bands, row.followers ?? null) }));
    return { items, count: items.length };
  }

  /**
   * Tells each newly invited influencer, by email, that the invitation exists. A send that fails is
   * logged and does not undo the invitation: the row is what the app reads, the email is the nudge.
   */
  private async mailInvitations(campaignTitle: string, invitations: Array<{ id: string; influencerId: string }>) {
    const rows = await this.db
      .select({ influencerId: schema.influencers.id, email: schema.users.email, fullName: schema.users.fullName })
      .from(schema.influencers)
      .innerJoin(schema.users, eq(schema.users.id, schema.influencers.userId))
      .where(inArray(schema.influencers.id, invitations.map((i) => i.influencerId)));
    const byInfluencer = new Map(rows.map((row) => [row.influencerId, row]));
    for (const invitation of invitations) {
      const row = byInfluencer.get(invitation.influencerId);
      if (!row) continue;
      // The link names the invitation it is about. The reader lands on that invitation instead of a
      // list she has to search, and a person holding more than one invitation is not sent to the
      // wrong one: the id is the record this message was written from.
      const link = `${await appUrl(this.settings, 'mobile')}/invitations?invitation=${invitation.id}`;
      await this.mail.send({
        to: row.email,
        subject: `دعوة جديدة: ${campaignTitle}`,
        text:
          `مرحبًا ${row.fullName},\n\n` +
          `وصلتك دعوة للمشاركة في حملة «${campaignTitle}» على ZMarketeer.\n` +
          `افتح التطبيق لمراجعة تفاصيل الدعوة:\n${link}\n`,
      });
    }
  }

  /** Invites influencers to a campaign. Only active campaigns take invitations. */
  /**
   * One audit row for an invitation's own history.
   *
   * Invitations change state in six places and none of them left a record, so the audit trail could say
   * what a brand did to its money but not what happened to the people it invited. The row carries the
   * brand's organization, the invitation as the subject, and the state before and after, so a reader
   * does not have to know which writer wrote it.
   *
   * The actor is the person whose request caused the change. Where no person is behind it - the worker
   * expiring an invitation past its window - the row is SYSTEM and says so rather than blaming someone.
   */
  private async auditInvitation(
    exec: Executor,
    invitation: { id: string; campaignId: string },
    action: string,
    actorUserId: string | null,
    from: unknown,
    to: unknown,
    metadata: Record<string, unknown> = {},
  ) {
    const [campaign] = await exec
      .select({ brandId: schema.campaigns.brandId })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, invitation.campaignId));
    if (!campaign) return;
    // Read through the same handle as the write. `organizationOf` uses the pool, and asking the pool for a
    // second connection while this transaction holds one is how a two-connection pool deadlocks.
    const [brand] = await exec
      .select({ organizationId: schema.brands.organizationId })
      .from(schema.brands)
      .where(eq(schema.brands.id, campaign.brandId));
    await recordAudit(exec as never, {
      scope: 'BRAND',
      organizationId: brand?.organizationId ?? null,
      actorUserId,
      actorKind: actorUserId ? 'USER' : 'SYSTEM',
      action,
      subjectKind: 'INVITATION',
      subjectId: invitation.id,
      from,
      to,
      metadata: { campaignId: invitation.campaignId, ...metadata },
    });
  }

  async invite(ctx: BrandContext, campaignId: string, input: z.infer<typeof inviteSchema>, actorUserId: string | null = null) {
    const [campaign] = await this.db
      .select()
      .from(schema.campaigns)
      .where(and(eq(schema.campaigns.id, campaignId), eq(schema.campaigns.brandId, ctx.brandId)));
    if (!campaign) throw new NotFoundException('Campaign not found');
    // Where a direct invitation is allowed: only while the responses are being collected. From
    // AWAITING_PAYMENT onward the cost is fixed - the brand has been asked for a total built from the
    // agreements already reached - so another invitation would change what they owe after they were told
    // what it costs. ACTIVE is the worst case rather than the exception: an influencer invited to a
    // campaign that is already paid for is someone nobody was charged for, and she still accrues a
    // settlement, which is a liability the platform created by accepting the request.
    const late = input.lateAddition === true;
    if (late) {
      // The one path that may invite after the cost is fixed, and only into a state where a top-up can follow.
      if (!['ACTIVE', 'AWAITING_PAYMENT'].includes(campaign.status)) {
        throw new ConflictException({
          code: 'CAMPAIGN_NOT_INVITABLE',
          message: 'A participant can be added only while the campaign is running or waiting for payment',
        });
      }
      // The only case where the two rules genuinely conflict: a receipt for the quoted total is waiting for the
      // platform. Adding someone now would change what that receipt was quoted against.
      const [inFlight] = await this.db
        .select({ id: schema.campaignPayments.id })
        .from(schema.campaignPayments)
        .where(
          and(
            eq(schema.campaignPayments.campaignId, campaignId),
            eq(schema.campaignPayments.kind, 'CAMPAIGN'),
            eq(schema.campaignPayments.status, 'SUBMITTED'),
          ),
        )
        .limit(1);
      if (inFlight) {
        throw new ConflictException({
          code: 'CAMPAIGN_TOTAL_BEING_PAID',
          message: 'The campaign\'s total is being paid, so adding a participant now would change what was quoted',
        });
      }
    } else if (campaign.status !== 'COLLECTING_RESPONSES') {
      const costFixed = ['AWAITING_PAYMENT', 'PAID_AWAITING_VERIFICATION', 'ACTIVE'].includes(campaign.status);
      throw new ConflictException({
        code: costFixed ? 'CAMPAIGN_COST_FIXED' : 'CAMPAIGN_NOT_INVITABLE',
        message: costFixed
          ? 'The campaign\'s cost is already fixed, so no more influencers can be invited'
          : 'Campaign must be active to invite influencers',
        // Said so the screen can offer the path that exists instead of a bare refusal.
        ...(costFixed && ['ACTIVE', 'AWAITING_PAYMENT'].includes(campaign.status) ? { lateAdditionAvailable: true } : {}),
      });
    }

    // Who this call invites. An explicit list is taken as sent; a group is resolved here, and a member
    // the brand could no longer invite is reported rather than silently dropped, so the screen can say
    // what happened without re-deriving it.
    let targets = input.influencerIds ?? [];
    let fromGroup: { id: string; name: string; resolved: number; invited: number; skipped: number } | null = null;
    const skippedMembers: Array<{ influencerId: string; reason: 'ALREADY_INVITED' | 'NOT_AVAILABLE' | 'WRONG_COUNTRY' }> = [];
    if (input.groupId) {
      const [group] = await this.db
        .select({ id: schema.influencerGroups.id, name: schema.influencerGroups.name })
        .from(schema.influencerGroups)
        .where(and(eq(schema.influencerGroups.id, input.groupId), eq(schema.influencerGroups.brandId, ctx.brandId)));
      // Another brand's group is not found, not forbidden: a 403 would confirm the id exists.
      if (!group) throw new NotFoundException({ code: 'GROUP_NOT_FOUND', message: 'No such group' });
      const members = await this.db
        .select({ influencerId: schema.influencerGroupMembers.influencerId })
        .from(schema.influencerGroupMembers)
        .where(eq(schema.influencerGroupMembers.groupId, group.id));
      const resolved = members.map((member) => member.influencerId).filter((id): id is string => Boolean(id));
      const available = resolved.length
        ? await this.db
            .select({ id: schema.influencers.id })
            .from(schema.influencers)
            .where(
              and(
                inArray(schema.influencers.id, resolved),
                eq(schema.influencers.approvalStatus, 'APPROVED'),
                eq(schema.influencers.isVisible, true),
              ),
            )
        : [];
      const usable = new Set(available.map((row) => row.id));
      for (const id of resolved) {
        if (!usable.has(id)) skippedMembers.push({ influencerId: id, reason: 'NOT_AVAILABLE' });
      }
      // A group is not a country: its members are whoever the brand collected, and the campaign's country
      // is what the money and the rates are in. Members who work elsewhere are reported, not invited.
      const groupCountry = await campaignCountryCode(this.db, campaignId);
      const groupMembers = resolved.filter((id) => usable.has(id));
      const abroad = groupCountry
        ? new Set(
            (
              await this.db
                .select({ id: schema.influencers.id })
                .from(schema.influencers)
                .where(and(inArray(schema.influencers.id, groupMembers), ne(schema.influencers.countryCode, groupCountry)))
            ).map((row) => row.id),
          )
        : new Set<string>();
      for (const id of groupMembers) {
        if (abroad.has(id)) skippedMembers.push({ influencerId: id, reason: 'WRONG_COUNTRY' });
      }
      targets = groupMembers.filter((id) => !abroad.has(id));
      fromGroup = { id: group.id, name: group.name, resolved: resolved.length, invited: 0, skipped: 0 };
      // Nothing to invite is its own answer: writing nothing and reporting zeros would look like a
      // group that quietly did nothing.
      if (targets.length === 0) {
        throw new BadRequestException({
          code: 'GROUP_HAS_NO_AVAILABLE_MEMBERS',
          message: 'None of this group\'s members can be invited to a campaign right now',
          skippedMembers,
        });
      }
    } else {
      await assertInfluencersInvitables(this.db, targets, await campaignCountryCode(this.db, campaignId));
    }

    // The invitation's branch comes from the campaign's own branches. Taking the brand's first
    // branch instead put a visit against a branch the campaign never targeted whenever a brand had
    // more than one: that is wrong data, not missing data, and it is invisible until someone reads
    // the branch report.
    const campaignBranches = await this.db
      .select({ id: schema.campaignBranches.branchId })
      .from(schema.campaignBranches)
      .where(eq(schema.campaignBranches.campaignId, campaignId))
      .orderBy(asc(schema.campaignBranches.branchId));
    if (campaignBranches.length === 0) {
      throw new BadRequestException('Campaign has no branches, so there is nowhere to send the influencer');
    }
    // The caller may name the branch, but only one the campaign actually targets. When the campaign
    // targets more than one and the caller names none, the invitation is refused: picking one here
    // would be a guess wearing a default's clothes, and the influencer is the one who has to turn up
    // somewhere. One branch is unambiguous, so it is taken silently.
    if (input.branchId && !campaignBranches.some((branch) => branch.id === input.branchId)) {
      throw new BadRequestException('The branch is not one of the campaign branches');
    }
    if (!input.branchId && campaignBranches.length > 1) {
      throw new BadRequestException('Campaign has several branches; choose the branch the influencer should visit');
    }
    const invitationBranchId = input.branchId ?? campaignBranches[0].id;
    // The brand picks a number of days, which means the whole of that day where the branch is, not
    // midnight UTC: an influencer planning against the date must still have the day it names.
    const [invitationBranch] = await this.db
      .select({ id: schema.branches.id, name: schema.branches.name, countryCode: schema.branches.countryCode })
      .from(schema.branches)
      .where(eq(schema.branches.id, invitationBranchId));
    // The window is hours, and it ends no later than the campaign itself: an invitation expires the
    // moment the campaign starts, because an influencer accepting a campaign that has already begun is
    // the thing this rule exists to stop. Both bounds are real, so the earlier one wins.
    const now = new Date();
    const validityHours = input.expiresInHours ?? (await this.settings.get('invitations')).defaultValidityHours;
    const windowEnd = new Date(now.getTime() + validityHours * 60 * 60 * 1000);
    // A late addition joins a campaign that is already under way, so its start date bounds nothing.
    const campaignStart = !late && campaign.startsOn ? startOfDayOn(invitationBranch?.countryCode, campaign.startsOn) : null;
    const expiresAt = campaignStart && campaignStart < windowEnd ? campaignStart : windowEnd;
    // A campaign that has already started has no invitation to give: refusing here says why, where
    // writing the row and letting it expire on arrival would look like a bug to both sides.
    if (expiresAt.getTime() <= now.getTime()) {
      throw new BadRequestException({
        code: 'CAMPAIGN_ALREADY_STARTED',
        message: 'The campaign has already started, so an invitation to it would expire on arrival',
        campaignStart,
      });
    }
    // Before anything is written: an invitation to a branch that prints visit hours but holds no
    // window is an invitation nobody can book, and the execution behind it can never reach check-in.
    // A branch in that state gets its windows derived here, and a branch that prints open visit hours
    // it cannot turn into a single window refuses the invitation with the branch named, exactly as
    // publish does. A branch that makes no visit promise passes through untouched.
    const derivedVisitWindows = invitationBranch
      ? await ensureBranchVisitWindows(this.db, invitationBranch)
      : [];
    // A branch with no bookable window does NOT refuse the invitation, and that is a decision with a
    // history: on 10 Dec this block refused it, on Ahmed's call, so that nobody would be sent work they
    // could not carry out. On 14 Dec he answered the same question the other way, on the card «إرسال
    // دعوة بدون موعد زيارة متاح»: the invitation may be sent, and what waits for the slots is the
    // campaign's start, not the invitation. The later answer wins - refusing here made the invitation
    // depend on a precondition he deliberately put later in the flow, and stopped a brand from inviting
    // while it sorted its branch hours.
    //
    // What still holds: the derivation above fills a branch's windows from the hours it prints, and
    // activation refuses a campaign whose branches print hours that cannot become a window. Booking is
    // where the missing calendar is answered now, with a sentence rather than an error - see bookVisit.

    // What each invitation offers. Her posted rate for this campaign's post type in this campaign's
    // currency comes first, because that number is hers: she set it in her profile, and a campaign pays
    // what its invitations offered rather than checking her against a brand ceiling at accrual. The
    // campaign's own per-influencer amount stays as the fallback for someone who has not priced this
    // type in this currency, and an explicit offer from the caller still wins over both, because
    // pricing one influencer differently is a person's decision and not a default's.
    const campaignPostTypes = await this.db
      .select({ type: schema.campaignTypes.type })
      .from(schema.campaignTypes)
      .where(eq(schema.campaignTypes.campaignId, campaignId));
    // A campaign that asks for several kinds of work has no single rate to prefill from, so it prefills
    // nothing from the profile: picking one of her rates would be a guess wearing a default's clothes.
    const rateType = campaignPostTypes.length === 1 ? campaignPostTypes[0].type : null;
    const postedRate = async (influencerId: string): Promise<number | null> => {
      if (!rateType) return null;
      const [rate] = await this.db
        .select({ amountNet: schema.influencerRates.amountNet })
        .from(schema.influencerRates)
        .where(
          and(
            eq(schema.influencerRates.influencerId, influencerId),
            eq(schema.influencerRates.type, rateType),
            eq(schema.influencerRates.currency, campaign.currency),
          ),
        );
      return rate?.amountNet ?? null;
    };
    const rows = await Promise.all(
      targets.map(async (influencerId) => ({
        campaignId,
        influencerId,
        branchId: invitationBranchId,
        offerNet:
          input.offerNet ??
          (campaign.paymentModel === 'PER_INFLUENCER'
            ? ((await postedRate(influencerId)) ?? campaign.amountPerInfluencer)
            : null),
        expiresAt,
        lateAddition: late,
        // The campaign's ask, unless this invitation was given its own list. Copied rather than joined, so the
        // invitation stays the record of what she was asked for even after the campaign's list is edited.
        deliverables: input.deliverables ?? campaign.deliverables ?? null,
      })),
    );

    const inserted = await this.db
      .insert(schema.invitations)
      .values(rows)
      .onConflictDoNothing()
      .returning();
    // One row per invitation, not one per batch: the trail is read per person, and a batch row would
    // make every invitation after the first invisible in her history.
    for (const invitation of inserted) {
      await this.auditInvitation(
        this.db,
        invitation,
        'INVITATION_SENT',
        actorUserId,
        null,
        { status: invitation.status, offerNet: invitation.offerNet, expiresAt: invitation.expiresAt },
        { batchSize: inserted.length, ...(late ? { lateAddition: true } : {}) },
      );
    }
    if (inserted.length > 0) await this.mailInvitations(campaign.name, inserted);
    // The windows the branch was missing come back with the batch, so the brand sees the capacity it
    // now has rather than meeting it later as a booking limit.
    if (fromGroup) {
      const written = new Set(inserted.map((invitation) => invitation.influencerId));
      // A member already invited to this campaign is skipped, never duplicated: the group is a
      // shortcut, and pressing it twice must not send the same invitation twice.
      for (const influencerId of targets) {
        if (!written.has(influencerId)) skippedMembers.push({ influencerId, reason: 'ALREADY_INVITED' });
      }
      fromGroup.invited = inserted.length;
      fromGroup.skipped = skippedMembers.length;
    }
    return {
      created: inserted.length,
      skipped: targets.length - inserted.length,
      invitations: inserted,
      derivedVisitWindows,
      ...(fromGroup ? { fromGroup, skippedMembers } : {}),
    };
  }

  /** Public tracking redirect: counts the click for the campaign and forwards to the landing page. */
  async track(code: string) {
    const [row] = await this.db
      .select({ invitationId: schema.invitations.id, campaignId: schema.invitations.campaignId, landingUrl: schema.campaigns.landingUrl })
      .from(schema.invitations)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(eq(schema.invitations.trackingCode, code));
    if (!row) throw new NotFoundException('Unknown tracking code');
    // Two counters, one click: the campaign-day total the report's KPIs read, and the invitation's own
    // count, which is what the design draws beside the code and beside her name. The increment is done
    // in the database rather than read-then-write, so two opens at once cannot lose one.
    await Promise.all([
      this.bumpMetric(row.campaignId, { clicks: 1 }),
      this.db.update(schema.invitations).set({ clicks: sql`${schema.invitations.clicks} + 1` }).where(eq(schema.invitations.id, row.invitationId)),
    ]);
    return { campaignId: row.campaignId, landingUrl: row.landingUrl };
  }

  private async bumpMetric(campaignId: string, delta: Partial<{ clicks: number; couponRedemptions: number; visits: number; reach: number }>) {
    const d = day();
    const [existing] = await this.db
      .select()
      .from(schema.campaignDailyMetrics)
      .where(and(eq(schema.campaignDailyMetrics.campaignId, campaignId), eq(schema.campaignDailyMetrics.day, d)));
    if (!existing) {
      await this.db.insert(schema.campaignDailyMetrics).values({
        campaignId,
        day: d,
        clicks: delta.clicks ?? 0,
        couponRedemptions: delta.couponRedemptions ?? 0,
        visits: delta.visits ?? 0,
        reach: delta.reach ?? 0,
      });
      return;
    }
    await this.db
      .update(schema.campaignDailyMetrics)
      .set({
        clicks: sql`${schema.campaignDailyMetrics.clicks} + ${delta.clicks ?? 0}`,
        couponRedemptions: sql`${schema.campaignDailyMetrics.couponRedemptions} + ${delta.couponRedemptions ?? 0}`,
        visits: sql`${schema.campaignDailyMetrics.visits} + ${delta.visits ?? 0}`,
        reach: sql`${schema.campaignDailyMetrics.reach} + ${delta.reach ?? 0}`,
      })
      .where(and(eq(schema.campaignDailyMetrics.campaignId, campaignId), eq(schema.campaignDailyMetrics.day, d)));
  }

  /**
   * QR check-in by branch staff. Scoped to the caller's branches and to today's booked visit.
   *
   * `branchId` binds the check-in to the branch the code was scanned at. Without it a brand-wide
   * caller can check a visit in at any branch of the brand, which records the wrong place: the
   * branch's own hours and capacity are what decide whether a visit was on time.
   */
  async checkIn(ctx: BrandContext, token: string, branchId?: string) {
    const [invitation] = await this.db
      .select({
        id: schema.invitations.id,
        status: schema.invitations.status,
        executionStatus: schema.invitations.executionStatus,
        branchId: schema.invitations.branchId,
        visitAt: schema.invitations.visitAt,
        campaignId: schema.invitations.campaignId,
        campaignBrandId: schema.campaigns.brandId,
      })
      .from(schema.invitations)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(eq(schema.invitations.qrToken, token));
    if (!invitation || invitation.campaignBrandId !== ctx.brandId) throw new NotFoundException('Invalid check-in code');
    if (branchId && invitation.branchId !== branchId) {
      throw new ConflictException('This visit belongs to another branch');
    }
    if (ctx.branchIds.length && invitation.branchId && !ctx.branchIds.includes(invitation.branchId)) {
      throw new ForbiddenException('This visit belongs to another branch');
    }
    assertExecutionTransition(invitation.executionStatus as never, 'CHECKED_IN');
    if (!invitation.visitAt || invitation.visitAt.toISOString().slice(0, 10) !== day()) {
      throw new ConflictException('The visit is not booked for today');
    }
    const updated = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(schema.invitations)
        .set({ executionStatus: 'CHECKED_IN', checkedInAt: new Date(), updatedAt: new Date() })
        .where(eq(schema.invitations.id, invitation.id))
        .returning();
      // Arriving is not delivering: the row stays accrued. It becomes payable when the coverage for the
      // visit is approved, because a check-in says she was at the branch and the coverage says the work was
      // done. Releasing money here is what let a rejected visit pay.
      void row;
      return row;
    });
    await this.bumpMetric(invitation.campaignId, { visits: 1 });
    return updated;
  }

  /** Coupon redemption recorded at the branch. */
  async redeemCoupon(ctx: BrandContext, code: string) {
    const [invitation] = await this.db
      .select({ id: schema.invitations.id, campaignId: schema.invitations.campaignId })
      .from(schema.invitations)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(and(eq(schema.invitations.couponCode, code), eq(schema.campaigns.brandId, ctx.brandId)));
    if (!invitation) throw new NotFoundException('Unknown coupon');
    await this.bumpMetric(invitation.campaignId, { couponRedemptions: 1 });
    return { campaignId: invitation.campaignId, couponCode: code };
  }

  /** Booking a visit issues the QR token, coupon and tracking code in one step. */
  /**
   * Booking a visit holds a place in one of the branch's visit windows. A branch with no windows
   * cannot take a booking at all, and a window that is at capacity refuses the next one: both
   * refusals happen inside the transaction that writes the booking, with the window row locked, so
   * two bookings cannot both take the last place. Capacity counts every invitation that still holds
   * a place in that window on that day, whatever stage it has reached since.
   */
  async bookVisit(invitationId: string, visitAt: Date, actorUserId: string | null = null) {
    if (visitAt.getTime() < Date.now() - 86_400_000) throw new ConflictException('Visit date is in the past');
    return this.db.transaction(async (tx) => {
      const [invitation] = await tx.select().from(schema.invitations).where(eq(schema.invitations.id, invitationId)).for('update');
      if (!invitation) throw new NotFoundException('Invitation not found');
      // Booking is the first move of the execution axis, so it needs a finished agreement behind it.
      if (invitation.status !== 'COMPLETED') {
        throw new ConflictException('A visit can be booked only once the agreement is complete');
      }
      assertExecutionTransition(invitation.executionStatus as never, 'BOOKED');
      if (!invitation.branchId) throw new ConflictException('This invitation has no branch, so it has no visit windows');
      const [branch] = await tx
        .select({ countryCode: schema.branches.countryCode })
        .from(schema.branches)
        .where(eq(schema.branches.id, invitation.branchId));
      if (!branch) throw new NotFoundException('Branch not found');
      const slot = zonedVisitSlot(branch.countryCode, visitAt);
      const windows = await tx
        .select()
        .from(schema.visitWindows)
        .where(and(eq(schema.visitWindows.branchId, invitation.branchId), eq(schema.visitWindows.dayOfWeek, slot.dayOfWeek)));
      // No window yet is not a failure of hers: it is the brand's branch not having published visit
      // times. Said as that, in the language she reads, because she accepted an invitation the platform
      // allowed her to accept (see `invite`) and the app must not answer her with a bare error.
      if (!windows.length) {
        throw new ConflictException(
          'لم ينشر المعلن مواعيد الزيارة لهذا الفرع بعد. ستظهر المواعيد هنا فور إتاحتها، ويمكنك قبول الدعوة والانتظار دون أن تفقدي المشاركة.',
        );
      }
      const window = windows.find((row) => asHHMM(row.startsAt) <= slot.hhmm && slot.hhmm < asHHMM(row.endsAt));
      if (!window) throw new ConflictException('The requested time is outside this branch visit windows');
      // Lock the window itself: the capacity check and the write below must not interleave with
      // another booking for the same window.
      await tx.select({ id: schema.visitWindows.id }).from(schema.visitWindows).where(eq(schema.visitWindows.id, window.id)).for('update');
      const held = await tx
        .select({ visitAt: schema.invitations.visitAt })
        .from(schema.invitations)
        .where(
          and(
            eq(schema.invitations.branchId, invitation.branchId),
            inArray(schema.invitations.executionStatus, OCCUPYING_EXECUTION),
          ),
        );
      const taken = held.filter((row) => {
        if (!row.visitAt) return false;
        const other = zonedVisitSlot(branch.countryCode, new Date(row.visitAt));
        return other.dateKey === slot.dateKey && other.hhmm >= asHHMM(window.startsAt) && other.hhmm < asHHMM(window.endsAt);
      }).length;
      if (taken >= window.maxVisitors) throw new ConflictException('This visit window is fully booked');
      const [updated] = await tx
        .update(schema.invitations)
        .set({
          executionStatus: 'BOOKED',
          visitAt,
          qrToken: invitation.qrToken ?? randomToken(16),
          couponCode: invitation.couponCode ?? `ZM-${readableCode(6)}`,
          trackingCode: invitation.trackingCode ?? randomToken(6),
          updatedAt: new Date(),
        })
        .where(eq(schema.invitations.id, invitationId))
        .returning();
      await this.auditInvitation(
        tx,
        updated,
        'INVITATION_VISIT_BOOKED',
        actorUserId,
        { executionStatus: invitation.executionStatus, visitAt: invitation.visitAt },
        { executionStatus: updated.executionStatus, visitAt: updated.visitAt },
      );
      return updated;
    });
  }

  /**
   * The influencer asks for a different number than the campaign's offer. Accepting the offer settles
   * the price and completes the agreement in one move, so PRICED exists only for a counter-offer: it
   * records the number and the moment it was asked for, and it waits for the brand.
   */
  async proposePrice(invitationId: string, net: number, actorUserId: string | null = null) {
    const [invitation] = await this.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitationId));
    if (!invitation) throw new NotFoundException('Invitation not found');
    // A counter-offer is a different number than the one offered, so there has to be an offer to differ
    // from. Without this an invitation that carries no amount at all could acquire a cash price nobody
    // offered - on a gift campaign, and equally on a budget campaign that never set a budget.
    await this.assertCounterOfferIsMeaningful(invitation.campaignId, invitation.offerNet);
    // A late addition is paid for by a top-up quoted at the offered price. A counter-offer would change the
    // quote after the brand was told the cost, and that is the conflict the whole path exists to avoid.
    if (invitation.lateAddition) {
      throw new ConflictException({
        code: 'LATE_ADDITION_FIXED_PRICE',
        message: 'This participant was added after the cost was fixed, so the offered price is the price',
      });
    }
    assertAgreementTransition(invitation.status as never, 'PRICED');
    const [updated] = await this.db
      .update(schema.invitations)
      .set({ status: 'PRICED', proposedNet: net, proposedAt: new Date(), updatedAt: new Date() })
      .where(eq(schema.invitations.id, invitationId))
      .returning();
    await this.notifications.emit(this.db, await priceProposedRows(this.db, invitationId, net));
    await this.auditInvitation(
      this.db,
      invitation,
      'INVITATION_PRICE_PROPOSED',
      actorUserId,
      { status: invitation.status, offerNet: invitation.offerNet },
      { status: updated.status, proposedNet: updated.proposedNet },
    );
    return updated;
  }

  /**
   * The brand agrees to the number the influencer asked for, which is what completes a priced
   * agreement. The invitation is reached through the campaign, so a brand cannot approve an
   * invitation that belongs to someone else.
   */
  /**
   * The two conditions that make a counter-offer meaningful.
   *
   * The campaign must pay money at all, and the invitation must carry an amount to differ from. Both are
   * checked at the point of proposing and again at the point of approving, because a route that trusts the
   * earlier gate is one route away from a cash amount nobody offered.
   */
  private async assertCounterOfferIsMeaningful(campaignId: string, offerNet: number | null) {
    const [campaign] = await this.db
      .select({ compensation: schema.campaigns.compensation })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, campaignId));
    if (campaign?.compensation === 'GIFT') {
      throw new ConflictException({
        code: 'GIFT_CAMPAIGN_HAS_NO_PRICE',
        message: 'This campaign pays in gifts, so there is no amount to counter-offer',
      });
    }
    if (offerNet === null) {
      throw new ConflictException({
        code: 'NO_OFFER_TO_COUNTER',
        message: 'This invitation carries no amount, so there is nothing to counter-offer',
      });
    }
  }

  async approvePrice(ctx: BrandContext, campaignId: string, invitationId: string, actorUserId: string | null = null) {
    const [campaign] = await this.db
      .select()
      .from(schema.campaigns)
      .where(and(eq(schema.campaigns.id, campaignId), eq(schema.campaigns.brandId, ctx.brandId)));
    if (!campaign) throw new NotFoundException('Campaign not found');
    const [invitation] = await this.db
      .select()
      .from(schema.invitations)
      .where(and(eq(schema.invitations.id, invitationId), eq(schema.invitations.campaignId, campaignId)));
    if (!invitation) throw new NotFoundException('Invitation not found');
    // Approving is only meaningful against a number someone proposed. PENDING can reach COMPLETED by
    // the influencer accepting the offer, but a brand cannot complete an agreement by itself.
    if (invitation.status !== 'PRICED') throw new ConflictException('This invitation carries no proposed price to approve');
    if (invitation.lateAddition) {
      throw new ConflictException({ code: 'LATE_ADDITION_FIXED_PRICE', message: 'A late addition completes only when its top-up is approved' });
    }
    // Checked again here rather than trusted from the propose step: an approval is what creates the amount,
    // so this is the last gate before money exists.
    await this.assertCounterOfferIsMeaningful(campaignId, invitation.offerNet);
    const staged: StagedPush[] = [];
    const updated = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(schema.invitations)
        .set({
          status: 'COMPLETED',
          priceApprovedAt: new Date(),
          // coalesce, so a second write to the same agreement can never move the moment it was reached.
          acceptedAt: sql`coalesce(${schema.invitations.acceptedAt}, now())`,
          updatedAt: new Date(),
        })
        .where(eq(schema.invitations.id, invitationId))
        .returning();
      if (row) await this.settlements.accrue(tx as never, invitationId);
      // The thread is the third thing this moment creates, and it belongs in the same transaction as
      // the agreement it belongs to: committed apart, a failure between them leaves an agreement whose
      // two sides have nowhere to talk.
      await this.openAgreementThread(tx, invitationId, actorUserId);
      staged.push(...(await this.notifications.stage(tx, await priceApprovedRows(tx, invitationId))));
      return row;
    });
    await this.notifications.push(staged);
    // The brand agreeing to her number is the moment the figure becomes settled, so the row carries
    // both numbers rather than only the state.
    await recordAudit(this.db, {
      scope: 'BRAND',
      organizationId: await this.organizationOf(ctx.brandId),
      actorUserId: null,
      actorKind: 'SYSTEM',
      action: 'INVITATION_PRICE_APPROVED',
      subjectKind: 'INVITATION',
      subjectId: invitationId,
      from: { status: invitation.status, proposedNet: invitation.proposedNet },
      to: { status: updated.status, agreedNet: invitation.proposedNet, currency: campaign.currency },
      metadata: { campaignId, brandId: ctx.brandId, offerNet: invitation.offerNet },
    });
    return updated;
  }

  /**
   * Accepts an invitation, and refuses when the campaign behind it is not running.
   *
   * The agreement axis says nothing about whether the campaign is live: a paused campaign is still a
   * row the influencer can see, and accepting into it would put her on the hook for a visit the brand
   * has stopped paying for. The check and the write are one statement, so a pause that lands between
   * reading and writing cannot slip through, and the refusal carries the campaign's own state so the
   * screen can say why instead of offering a button that fails.
   */
  async acceptInvitation(invitationId: string, actorUserId: string | null = null) {
    const [invitation] = await this.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitationId));
    if (!invitation) throw new NotFoundException('Invitation not found');
    // A late addition agrees but does not complete: it waits, with no settlement, for the top-up that pays
    // for it (see releaseLateAdditions). Everything below that makes the agreement final is therefore skipped.
    const late = invitation.lateAddition;
    assertAgreementTransition(invitation.status as never, late ? 'ACCEPTED' : 'COMPLETED');
    // The campaign's own deadline, read from the campaign rather than trusted from the invitation: the
    // deadline belongs to the campaign, and an invitation accepted after it is an agreement the brand has
    // already stopped taking. Computed here rather than written by a sweep, so the refusal cannot be late:
    // a sweep leaves a window in which the clock has passed and the row still says PENDING.
    const [campaign] = await this.db
      .select({ deadline: schema.campaigns.invitationDeadline })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, invitation.campaignId));
    const deadline = campaign?.deadline ?? null;
    if (deadline) {
      const today = new Date().toISOString().slice(0, 10);
      if (today > deadline) {
        throw new ConflictException({
          code: 'INVITATION_DEADLINE_PASSED',
          message: 'The campaign stopped accepting invitations on ' + deadline,
        });
      }
    }
    // The agreement and the money it creates land together: a completed agreement with no settlement row
    // would be a promise the platform cannot pay, and a settlement with no completed agreement a debt
    // nobody agreed to.
    const updated = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(schema.invitations)
        .set({
          status: late ? 'ACCEPTED' : 'COMPLETED',
          ...(late ? {} : { acceptedAt: sql`coalesce(${schema.invitations.acceptedAt}, now())` }),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.invitations.id, invitationId),
            // Answers are taken while the campaign is still collecting them. COLLECTING_RESPONSES is where
            // a campaign submitted under the settled order sits; ACTIVE is where a campaign started under
            // the old order sits, and its invitations went out at activation, so its influencers may still
            // be answering. Requiring ACTIVE alone deadlocked every new campaign: the invitations were out,
            // nobody could accept one, no price was agreed, and the cost could never be built.
            sql`exists (select 1 from ${schema.campaigns} c where c.id = ${schema.invitations.campaignId} and c.status in (${sql.raw(late ? "'ACTIVE', 'AWAITING_PAYMENT'" : "'COLLECTING_RESPONSES', 'ACTIVE'")}))`,
          ),
        )
        .returning();
      if (row && !late) await this.settlements.accrue(tx as never, invitationId);
      // The agreement and the thread it opens are one event: the invitation is accepted and the pair
      // has somewhere to talk, or neither happened.
      if (row && !late) await this.openAgreementThread(tx, invitationId, actorUserId);
      if (row) {
        await this.auditInvitation(
          tx,
          row,
          'INVITATION_ACCEPTED',
          actorUserId,
          { status: invitation.status },
          { status: row.status, agreedNet: row.proposedNet ?? row.offerNet, ...(late ? { awaitingTopup: true } : {}) },
        );
      }
      return row;
    });
    if (!updated) {
      const [campaign] = await this.db
        .select({ status: schema.campaigns.status })
        .from(schema.campaigns)
        .where(eq(schema.campaigns.id, invitation.campaignId));
      throw new ConflictException({
        code: 'CAMPAIGN_NOT_ACTIVE',
        message: 'Campaign is not active',
        campaignStatus: campaign?.status ?? null,
      });
    }
    return updated;
  }

  /**
   * The thread a reached agreement opens between the brand and the influencer.
   *
   * At acceptance, not at the invitation: an invitation that is declined, ignored or never opened must
   * not leave an inbox behind for a relationship that never existed. Not at the first coverage either,
   * because a reschedule and a visit code that will not scan both happen before the visit, and that is
   * exactly when the two sides need somewhere to say so.
   *
   * Idempotent by the database rather than by a check: (brand, influencer) is unique for this kind, so
   * a second agreement between the same two people, or a retried request, finds the thread already
   * there instead of opening a second inbox.
   */
  private async openAgreementThread(exec: Executor, invitationId: string, createdByUserId: string | null) {
    const [row] = await exec
      .select({ brandId: schema.campaigns.brandId, influencerId: schema.invitations.influencerId })
      .from(schema.invitations)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(eq(schema.invitations.id, invitationId));
    if (!row) return;
    await this.chat.ensureBrandInfluencerThread(
      {
        brandId: row.brandId,
        influencerId: row.influencerId,
        createdByUserId,
      },
      exec,
    );
  }

  async setInvitationStatus(invitationId: string, to: 'ACCEPTED' | 'DECLINED' | 'CANCELED' | 'COMPLETED', actorUserId: string | null = null) {
    const [invitation] = await this.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitationId));
    if (!invitation) throw new NotFoundException('Invitation not found');
    assertAgreementTransition(invitation.status as never, to);
    // A late addition is completed by exactly one thing: the approval of the top-up that covers it. Any other
    // route to COMPLETED would start a settlement nobody was charged for, which is what this path forbids.
    if (invitation.lateAddition && to === 'COMPLETED' && invitation.status !== 'COMPLETED') {
      throw new ConflictException({ code: 'LATE_ADDITION_NOT_PAID', message: 'This participant was added late and is completed only by an approved top-up' });
    }
    // And a late row that a top-up is waiting on cannot be cancelled underneath it.
    if (invitation.lateAddition && invitation.topupPaymentId && to === 'CANCELED') {
      throw new ConflictException({ code: 'LATE_ADDITION_IN_PAYMENT', message: 'A top-up covering this participant is awaiting review' });
    }
    // Cancelling the agreement gives back the slot its booking was holding; leaving the booking in
    // place would keep a visit that can no longer happen on the branch's calendar.
    const cancelExecution = to === 'CANCELED' && OCCUPYING_EXECUTION.includes(invitation.executionStatus as never);
    const [updated] = await this.db
      .update(schema.invitations)
      .set({
        status: to,
        ...(to === 'COMPLETED' ? { acceptedAt: sql`coalesce(${schema.invitations.acceptedAt}, now())` } : {}),
        ...(cancelExecution ? { executionStatus: 'CANCELED' as const } : {}),
        updatedAt: new Date(),
      })
      .where(eq(schema.invitations.id, invitationId))
      .returning();
    // A cancelled agreement, and a check-in cancelled with it, is work nobody will be paid for: it must not
    // sit in the ledger as an agreement worth its amount, and it must not appear on her statement as a line
    // worth nothing. Voiding the row takes it out of both without deleting the record of it.
    if (to === 'CANCELED') {
      await this.settlements.void(this.db, invitationId, 'إلغاء المشاركة: لا مقابل عن زيارة أو اتفاق ملغى');
    }
    if (to === 'ACCEPTED' || to === 'DECLINED') {
      await this.notifications.emit(this.db, await invitationAnsweredRows(this.db, invitationId, to));
    }
    await this.auditInvitation(
      this.db,
      invitation,
      `INVITATION_${to}`,
      actorUserId,
      { status: invitation.status, executionStatus: invitation.executionStatus },
      { status: updated.status, executionStatus: updated.executionStatus },
    );
    return updated;
  }
}

/**
 * Releases the queue a wizard draft was holding: the invitations it carries are created now that the
 * campaign is live.
 *
 * A released invitation expires at the campaign's end date, in the zone of the branch it is for: an
 * influencer cannot accept into a campaign that is over, and the campaign page cannot fill with rows
 * that mean nothing. A campaign with no end date is refused rather than given an invented window, and a
 * queue row that would already be expired is refused with the row named instead of dropped.
 */
export type DerivedVisitWindowNotice = {
  branchId: string;
  branchName: string;
  dayOfWeek: number;
  startsAt: string;
  endsAt: string;
  maxVisitors: number;
};

/**
 * A campaign is about to go live, which is the moment its branches start offering visits. A branch
 * that prints visit hours but has no windows cannot be booked at all, and nothing else would create
 * them: the brand's hours save fills a branch that has never had windows, but only when the hours
 * themselves are saved again.
 *
 * So publish derives them here, from the same function the hours save uses, and only for a branch that
 * has none: a branch whose capacity the brand set is the record bookings are counted against, and
 * publish must never overwrite it.
 *
 * A branch that prints open visit hours and still derives nothing is refused rather than published
 * with an empty calendar, naming the branch and the days it prints as closed. A branch with no visit
 * hours at all is left alone: it makes no visit promise, so there is nothing to derive and nothing to
 * refuse.
 */
export async function ensureCampaignVisitWindows(db: Db, campaignId: string): Promise<DerivedVisitWindowNotice[]> {
  const branches = await db
    .select({ id: schema.branches.id, name: schema.branches.name })
    .from(schema.campaignBranches)
    .innerJoin(schema.branches, eq(schema.branches.id, schema.campaignBranches.branchId))
    .where(eq(schema.campaignBranches.campaignId, campaignId));

  const derived: DerivedVisitWindowNotice[] = [];
  for (const branch of branches) {
    derived.push(...(await ensureBranchVisitWindows(db, branch)));
  }
  return derived;
}

/**
 * The same derivation for one branch, because publish is not the only door that needs it.
 *
 * An invitation is a promise that a visit can happen at the branch it names. Publish fills a branch
 * that prints visit hours and has none, but a campaign that went live before that derivation existed,
 * or a branch whose hours arrived on another path, can still be holding an empty calendar: the
 * invitation would then be unbookable, the execution could never reach check-in, and the coverage
 * that depends on check-in could never be submitted. So sending an invitation asks the same question
 * publish asks, through the same function, and gets the same answer.
 *
 * A branch that already has windows is left exactly as it is: the brand's capacity is the record
 * bookings are counted against, and neither publish nor an invitation may overwrite it. A branch that
 * prints no visit hours at all is also left alone: it makes no visit promise, so there is nothing to
 * derive, and refusing here would be refusing to send an invitation the brand is entitled to send.
 */
export async function ensureBranchVisitWindows(
  db: Db,
  branch: { id: string; name: string },
): Promise<DerivedVisitWindowNotice[]> {
  const [existing] = await db
    .select({ id: schema.visitWindows.id })
    .from(schema.visitWindows)
    .where(eq(schema.visitWindows.branchId, branch.id))
    .limit(1);
  if (existing) return [];

  const hours = await db
    .select({
      kind: schema.branchWorkingHours.kind,
      dayOfWeek: schema.branchWorkingHours.dayOfWeek,
      isClosed: schema.branchWorkingHours.isClosed,
      opensAt: schema.branchWorkingHours.opensAt,
      closesAt: schema.branchWorkingHours.closesAt,
    })
    .from(schema.branchWorkingHours)
    .where(eq(schema.branchWorkingHours.branchId, branch.id));

  const windows = deriveVisitWindows(hours);
  if (windows.length > 0) {
    await db.insert(schema.visitWindows).values(windows.map((w) => ({ branchId: branch.id, ...w })));
    return windows.map((w) => ({ branchId: branch.id, branchName: branch.name, ...w }));
  }
  if (hasOpenVisitHours(hours)) {
    const closed = closedVisitDayNames(hours);
    throw new ConflictException(
      `الفرع ${branch.name} يعرض مواعيد زيارة${closed.length ? ` وأيام الزيارة فيه مغلقة: ${closed.join('، ')}` : ''}، ولا يمكن اشتقاق أي نافذة زيارة منه. اضبط مواعيد الزيارة أو أنشئ النوافذ أولاً.`,
    );
  }
  return [];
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

  const offerNet = campaign.paymentModel === 'PER_INFLUENCER' ? campaign.amountPerInfluencer : null;
  const inserted = await db
    .insert(schema.invitations)
    .values(
      queued.map((row) => ({
        campaignId,
        influencerId: row.influencerId,
        branchId: row.branchId,
        offerNet,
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
  return { created: inserted.length, skipped: queued.length - inserted.length, derivedVisitWindows, staged };
}
