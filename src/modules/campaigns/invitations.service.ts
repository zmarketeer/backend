import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { BrandContext } from '../../common/auth.types.js';
import { startOfDayOn, startOfTodayOn } from '../../common/local-day.js';
import { DB, schema, type Db } from '../../db/db.js';
import { MailService } from '../../mail/mail.service.js';
import { ChatService } from '../chat/chat.service.js';
import { bandForFollowers, influencerCardColumns } from '../influencers/influencers.service.js';
import { bandsForPlatform } from '../platform/settings.service.js';
import { invitationAnsweredRows, priceApprovedRows, priceProposedRows } from '../notifications/emitters.js';
import { NotificationsService, type Executor, type StagedPush } from '../notifications/notifications.service.js';
import { appUrl } from '../platform/app-urls.js';
import { recordAudit } from '../platform/audit.service.js';
import { SettingsService } from '../platform/settings.service.js';
import { agreedAmount, SettlementsService } from './settlements.service.js';
import { assertAgreementTransition, OCCUPYING_EXECUTION } from './state.js';
import { ensureBranchVisitWindows } from './visits.service.js';
import { offersCash } from './compensation.js';
import { invitationExpiresAt, invitationIsClosed } from './invitation-window.js';

export const inviteeSelectionSchema = z.object({
  invitees: z
    .array(z.object({ influencerId: z.string().uuid(), branchId: z.string().uuid().optional() }))
    .max(100),
});

export const inviteSchema = z
  .object({
    influencerIds: z.array(z.string().uuid()).min(1).max(100).optional(),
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
    groupId: z.string().uuid().optional(),
    branchId: z.string().uuid().optional(),
    offerNet: z.number().int().min(0).optional(),
    expiresInHours: z.number().int().min(1).max(48).optional(),
    lateAddition: z.boolean().optional(),
  })
  .refine((value) => Boolean(value.influencerIds) !== Boolean(value.groupId), {
    message: 'Send either influencerIds or groupId, not both',
  });

export type AuditInvitationEntry = {
  exec: Executor;
  // The row the change was made to. `influencerId`, `offerNet` and `proposedNet` are optional because a
  // caller may hold only the identity of the invitation; when they are here the record carries who was
  // invited and for how much, which is what a brand reads a trail for.
  invitation: { id: string; campaignId: string; influencerId?: string; offerNet?: number | null; proposedNet?: number | null };
  action: string;
  actorUserId: string | null;
  from: unknown;
  to: unknown;
  metadata?: Record<string, unknown>;
};

type SkippedMember = { influencerId: string; reason: 'ALREADY_INVITED' | 'NOT_AVAILABLE' | 'WRONG_COUNTRY' };
type GroupInviteSummary = { id: string; name: string; resolved: number; invited: number; skipped: number };

export async function assertInfluencersInvitables(
  db: Db,
  influencerIds: string[],
  campaignCountry?: string | null,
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
  if (campaignCountry) {
    const wrongCountry = influencerIds.filter((id) => {
      const row = known.get(id);
      return !!row?.countryCode && row.countryCode !== campaignCountry;
    });
    if (wrongCountry.length > 0) {
      throw new BadRequestException({
        code: 'INFLUENCERS_WRONG_COUNTRY',
        message: `These influencers do not work in this campaign's country (${campaignCountry}): ${wrongCountry.join(', ')}`,
        influencerIds: wrongCountry,
        countryCode: campaignCountry,
      });
    }
  }
}

export async function campaignCountryCode(db: Db, campaignId: string): Promise<string | null> {
  const rows = await db
    .select({ countryCode: schema.branches.countryCode })
    .from(schema.campaignBranches)
    .innerJoin(schema.branches, eq(schema.branches.id, schema.campaignBranches.branchId))
    .where(eq(schema.campaignBranches.campaignId, campaignId));
  const distinct = [...new Set(rows.map((r) => r.countryCode).filter((c): c is string => Boolean(c)))];
  return distinct.length === 1 ? distinct[0] : null;
}

@Injectable()
export class InvitationsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly notifications: NotificationsService,
    private readonly mail: MailService,
    private readonly settings: SettingsService,
    private readonly chat: ChatService,
    private readonly settlements: SettlementsService,
  ) {}

  private async organizationOf(brandId: string): Promise<string | null> {
    const [brand] = await this.db
      .select({ organizationId: schema.brands.organizationId })
      .from(schema.brands)
      .where(eq(schema.brands.id, brandId));
    return brand?.organizationId ?? null;
  }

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
        ...influencerCardColumns(),
      })
      .from(schema.campaignInvitees)
      .innerJoin(schema.influencers, eq(schema.influencers.id, schema.campaignInvitees.influencerId))
      .where(eq(schema.campaignInvitees.campaignId, campaignId))
      .orderBy(asc(schema.campaignInvitees.createdAt), asc(schema.campaignInvitees.influencerId));
    const bands = await this.settings.get('followerBands');
    const items = rows.map((row) => ({ ...row, band: bandForFollowers(bandsForPlatform(bands, row.largestPlatform ?? null), row.followers ?? null) }));
    return { items, count: items.length };
  }

  async auditInvitation(entry: AuditInvitationEntry) {
    const [campaign] = await entry.exec
      .select({ brandId: schema.campaigns.brandId, currency: schema.campaigns.currency })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, entry.invitation.campaignId));
    if (!campaign) return;
    const [brand] = await entry.exec
      .select({ organizationId: schema.brands.organizationId })
      .from(schema.brands)
      .where(eq(schema.brands.id, campaign.brandId));
    await recordAudit(entry.exec as never, {
      scope: 'BRAND',
      organizationId: brand?.organizationId ?? null,
      actorUserId: entry.actorUserId,
      actorKind: entry.actorUserId ? 'USER' : 'SYSTEM',
      action: entry.action,
      subjectKind: 'INVITATION',
      subjectId: entry.invitation.id,
      from: entry.from,
      to: entry.to,
      // Who, which campaign, and how much: the three things a reader of an invitation's history asks
      // before the state, so they travel on every row rather than on the writers that happen to have them.
      metadata: {
        campaignId: entry.invitation.campaignId,
        influencerId: entry.invitation.influencerId ?? null,
        // The price that binds the agreement: what she asked for once she has, the offer before that.
        amount: entry.invitation.proposedNet ?? entry.invitation.offerNet ?? null,
        currency: campaign.currency,
        ...(entry.metadata ?? {}),
      },
    });
  }

  async invite(ctx: BrandContext, campaignId: string, input: z.infer<typeof inviteSchema>, actorUserId: string | null = null) {
    const [campaign] = await this.db
      .select()
      .from(schema.campaigns)
      .where(and(eq(schema.campaigns.id, campaignId), eq(schema.campaigns.brandId, ctx.brandId)));
    if (!campaign) throw new NotFoundException('Campaign not found');

    const late = input.lateAddition === true;
    await this.assertInvitableState(campaign, late);
    const { targets, fromGroup, skippedMembers } = await this.resolveTargetInfluencers(ctx, campaignId, input);
    const { branchId, expiresAt, derivedVisitWindows } = await this.resolveBranchAndExpiry(campaign, input, late);
    const { rows, refused } = await this.buildInvitationRows({ campaign, targets, branchId, expiresAt, late, input });
    // Every person can be refused by name (no rate, a rate in another currency). An insert with no rows is not
    // an empty invitation list, it is a malformed statement, so the refusal path writes nothing at all.
    const inserted = rows.length === 0 ? [] : await this.insertInvitationsTx({ rows, actorUserId, late });
    await this.dispatchInviteNotifications(campaign.name, inserted);

    if (fromGroup) {
      const written = new Set(inserted.map((invitation) => invitation.influencerId));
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
      refused,
      derivedVisitWindows,
      ...(fromGroup ? { fromGroup, skippedMembers } : {}),
    };
  }

  private async assertInvitableState(campaign: typeof schema.campaigns.$inferSelect, late: boolean) {
    if (late) {
      if (!['ACTIVE', 'AWAITING_PAYMENT'].includes(campaign.status)) {
        throw new ConflictException({
          code: 'CAMPAIGN_NOT_INVITABLE',
          message: 'A participant can be added only while the campaign is running or waiting for payment',
        });
      }
      const [inFlight] = await this.db
        .select({ id: schema.campaignPayments.id })
        .from(schema.campaignPayments)
        .where(
          and(
            eq(schema.campaignPayments.campaignId, campaign.id),
            eq(schema.campaignPayments.kind, 'CAMPAIGN'),
            eq(schema.campaignPayments.status, 'SUBMITTED'),
          ),
        )
        .limit(1);
      if (inFlight) {
        throw new ConflictException({
          code: 'CAMPAIGN_TOTAL_BEING_PAID',
          message: "The campaign's total is being paid, so adding a participant now would change what was quoted",
        });
      }
      return;
    }
    if (campaign.status !== 'COLLECTING_RESPONSES') {
      const costFixed = ['AWAITING_PAYMENT', 'PAID_AWAITING_VERIFICATION', 'ACTIVE'].includes(campaign.status);
      throw new ConflictException({
        code: costFixed ? 'CAMPAIGN_COST_FIXED' : 'CAMPAIGN_NOT_INVITABLE',
        message: costFixed
          ? "The campaign's cost is already fixed, so no more influencers can be invited"
          : 'Campaign must be active to invite influencers',
        ...(costFixed && ['ACTIVE', 'AWAITING_PAYMENT'].includes(campaign.status) ? { lateAdditionAvailable: true } : {}),
      });
    }
  }

  private async resolveTargetInfluencers(
    ctx: BrandContext,
    campaignId: string,
    input: z.infer<typeof inviteSchema>,
  ): Promise<{ targets: string[]; fromGroup: GroupInviteSummary | null; skippedMembers: SkippedMember[] }> {
    const skippedMembers: SkippedMember[] = [];
    if (!input.groupId) {
      const targets = input.influencerIds ?? [];
      await assertInfluencersInvitables(this.db, targets, await campaignCountryCode(this.db, campaignId));
      return { targets, fromGroup: null, skippedMembers };
    }

    const [group] = await this.db
      .select({ id: schema.influencerGroups.id, name: schema.influencerGroups.name })
      .from(schema.influencerGroups)
      .where(and(eq(schema.influencerGroups.id, input.groupId), eq(schema.influencerGroups.brandId, ctx.brandId)));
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
    const groupCountry = await campaignCountryCode(this.db, campaignId);
    const groupMembers = resolved.filter((id) => usable.has(id));
    const abroad = groupCountry && groupMembers.length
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
    const targets = groupMembers.filter((id) => !abroad.has(id));
    if (targets.length === 0) {
      throw new BadRequestException({
        code: 'GROUP_HAS_NO_AVAILABLE_MEMBERS',
        message: "None of this group's members can be invited to a campaign right now",
        skippedMembers,
      });
    }
    return {
      targets,
      fromGroup: { id: group.id, name: group.name, resolved: resolved.length, invited: 0, skipped: 0 },
      skippedMembers,
    };
  }

  private async resolveBranchAndExpiry(
    campaign: typeof schema.campaigns.$inferSelect,
    input: z.infer<typeof inviteSchema>,
    late: boolean,
  ) {
    const campaignBranches = await this.db
      .select({ id: schema.campaignBranches.branchId })
      .from(schema.campaignBranches)
      .where(eq(schema.campaignBranches.campaignId, campaign.id))
      .orderBy(asc(schema.campaignBranches.branchId));
    if (campaignBranches.length === 0) {
      throw new BadRequestException('Campaign has no branches, so there is nowhere to send the influencer');
    }
    if (input.branchId && !campaignBranches.some((branch) => branch.id === input.branchId)) {
      throw new BadRequestException('The branch is not one of the campaign branches');
    }
    if (!input.branchId && campaignBranches.length > 1) {
      throw new BadRequestException('Campaign has several branches; choose the branch the influencer should visit');
    }
    const branchId = input.branchId ?? campaignBranches[0].id;
    const [invitationBranch] = await this.db
      .select({ id: schema.branches.id, name: schema.branches.name, countryCode: schema.branches.countryCode })
      .from(schema.branches)
      .where(eq(schema.branches.id, branchId));

    const now = new Date();
    const campaignStart = !late && campaign.startsOn ? startOfDayOn(invitationBranch?.countryCode, campaign.startsOn) : null;
    // The expiry follows the deadline the brand set, not the campaign's start day (#440). The start is a reason a
    // visit cannot be booked, not a reason an offer cannot be answered - and capping on it made a row expire six
    // days before the date the brand was shown and set.
    const expiresAt = invitationExpiresAt({
      now,
      explicitValidityHours: input.expiresInHours ?? null,
      defaultValidityHours: (await this.settings.get('invitations')).defaultValidityHours,
      invitationDeadline: campaign.invitationDeadline ?? null,
      countryCode: invitationBranch?.countryCode,
    });
    // A campaign that has already begun cannot take an invitation at all. This used to be enforced through the
    // expiry - the start day capped it, so the row "expired on arrival" - which made the start day the answer to
    // how long an offer stands (#440). It is a refusal about the campaign, so it is stated as one.
    // Compared as days, not instants: the campaign starts on a date where the branch is, and the first instant
    // of that date can already be behind the clock while the day itself has not begun (22:00Z for a Cairo
    // morning). Only a day that has passed refuses the invitation.
    if (campaignStart && campaignStart.getTime() < startOfTodayOn(invitationBranch?.countryCode, now).getTime()) {
      throw new BadRequestException({
        code: 'CAMPAIGN_ALREADY_STARTED',
        message: 'The campaign has already started, so an invitation to it would expire on arrival',
        campaignStart,
      });
    }
    if (expiresAt.getTime() <= now.getTime()) {
      throw new BadRequestException({
        code: 'CAMPAIGN_ALREADY_STARTED',
        message: 'The campaign has already started, so an invitation to it would expire on arrival',
        campaignStart,
      });
    }
    const derivedVisitWindows = invitationBranch ? await ensureBranchVisitWindows(this.db, invitationBranch) : [];
    return { branchId, expiresAt, derivedVisitWindows };
  }

  private async buildInvitationRows(input: {
    campaign: typeof schema.campaigns.$inferSelect;
    targets: string[];
    branchId: string;
    expiresAt: Date;
    late: boolean;
    input: z.infer<typeof inviteSchema>;
  }) {
    const { campaign, targets, branchId, expiresAt, late } = input;
    const campaignPostTypes = await this.db
      .select({ type: schema.campaignTypes.type })
      .from(schema.campaignTypes)
      .where(eq(schema.campaignTypes.campaignId, campaign.id));
    const rateType = campaignPostTypes.length === 1 ? campaignPostTypes[0].type : null;
    /**
     * Her posted rate for this post type, in the campaign's currency - or a refusal when she has one in another.
     *
     * The two cases are not the same and used to be answered identically. An influencer with **no** posted rate for
     * this type has not priced this work, and offering the campaign's own amount is the platform's intended offer.
     * An influencer whose rate exists **in another currency** has priced it, and substituting the campaign's default
     * for her number is a money surface stating something false: the offer looks normal and is not her price.
     *
     * So the mismatch refuses by name instead. "We could not price you, so we priced you as the default" is worse
     * than "we cannot price you yet", because the first one asks her to accept a number nobody chose for her.
     */
    const postedRate = async (influencerId: string): Promise<number | null> => {
      if (!rateType) return null;
      const rates = await this.db
        .select({ amountNet: schema.influencerRates.amountNet, currency: schema.influencerRates.currency })
        .from(schema.influencerRates)
        .where(and(eq(schema.influencerRates.influencerId, influencerId), eq(schema.influencerRates.type, rateType)));
      const inCampaignCurrency = rates.find((rate) => rate.currency === campaign.currency);
      if (inCampaignCurrency) return inCampaignCurrency.amountNet;
      const otherCurrency = rates[0];
      if (otherCurrency) {
        throw new BadRequestException({
          code: 'INFLUENCER_RATE_CURRENCY_MISMATCH',
          message: `سعرها مسجل بعملة ${otherCurrency.currency} والحملة بعملة ${campaign.currency}، فمش هنقدر نعرض عليها سعر من غير تحويل.`,
          influencerId,
          rateCurrency: otherCurrency.currency,
          campaignCurrency: campaign.currency,
        });
      }
      return null;
    };
    /**
     * Her rate on her profile, which is the number the discovery card shows and the number the queue path offers.
     *
     * A campaign-budget campaign used to invite through this door with `offerNet: null`, and nothing downstream
     * looked at the amount: `acceptInvitation` does not read it, `agreedAmount` answers null, and `accrue` returns
     * without writing a settlement. She held a valid invitation that owed her nothing, and nothing refused it and
     * nothing recorded it. A direct invite is the same agreement reached by a different door, so it carries the
     * same price and the same two refusals the queue path gives.
     */
    const profileOf = async (influencerId: string) => {
      const [profile] = await this.db
        .select({
          displayName: schema.influencers.displayName,
          ratePerCampaignNet: schema.influencers.ratePerCampaignNet,
          rateCurrency: schema.influencers.rateCurrency,
        })
        .from(schema.influencers)
        .where(eq(schema.influencers.id, influencerId));
      return profile ?? null;
    };
    const refused: { influencerId: string; displayName: string | null; reason: 'NO_RATE' | 'RATE_CURRENCY_MISMATCH' }[] = [];
    const rows = await Promise.all(
      targets.map(async (influencerId) => {
        const explicit = input.input.offerNet;
        // A campaign that pays in kind offers no money at all: the gift or the voucher is the value, and an
        // offer of 0 would read as a price.
        if (explicit === undefined && !offersCash(campaign.compensation)) {
          return { campaignId: campaign.id, influencerId, branchId, offerNet: null, offerSource: 'NONE' as const, expiresAt, lateAddition: late, deliverables: input.input.deliverables ?? campaign.deliverables ?? null };
        }
        let offerNet: number | null;
        // Where the number came from, written beside it so a screen can state the basis as a fact rather than
        // inferring it from her rate today.
        let offerSource: 'REQUEST' | 'POSTED_RATE' | 'CAMPAIGN_AMOUNT' | 'PROFILE_RATE';
        if (explicit !== undefined) {
          offerNet = explicit;
          offerSource = 'REQUEST';
        } else if (campaign.paymentModel === 'PER_INFLUENCER') {
          const herRate = await postedRate(influencerId);
          offerNet = herRate ?? campaign.amountPerInfluencer;
          // Two different facts: her own price for this post type, or the campaign's own amount used because
          // she has never priced this work.
          offerSource = herRate === null ? 'CAMPAIGN_AMOUNT' : 'POSTED_RATE';
        } else {
          const profile = await profileOf(influencerId);
          // No conversion, no invented exchange rate: her rate is in a currency or it is not this campaign's.
          if (profile && profile.ratePerCampaignNet !== null && profile.rateCurrency !== campaign.currency) {
            refused.push({ influencerId, displayName: profile.displayName, reason: 'RATE_CURRENCY_MISMATCH' });
            return null;
          }
          if (!profile || profile.ratePerCampaignNet === null) {
            refused.push({ influencerId, displayName: profile?.displayName ?? null, reason: 'NO_RATE' });
            return null;
          }
          offerNet = profile.ratePerCampaignNet;
          offerSource = 'PROFILE_RATE';
        }
        return { campaignId: campaign.id, influencerId, branchId, offerNet, offerSource, expiresAt, lateAddition: late, deliverables: input.input.deliverables ?? campaign.deliverables ?? null };
      }),
    );
    return { rows: rows.filter((row): row is NonNullable<typeof row> => row !== null), refused };
  }

  private async insertInvitationsTx(input: {
    rows: Array<typeof schema.invitations.$inferInsert>;
    actorUserId: string | null;
    late: boolean;
  }) {
    const inserted = await this.db.insert(schema.invitations).values(input.rows).onConflictDoNothing().returning();
    for (const invitation of inserted) {
      await this.auditInvitation({
        exec: this.db,
        invitation,
        action: 'INVITATION_SENT',
        actorUserId: input.actorUserId,
        from: null,
        to: { status: invitation.status, offerNet: invitation.offerNet, expiresAt: invitation.expiresAt },
        metadata: { batchSize: inserted.length, ...(input.late ? { lateAddition: true } : {}) },
      });
    }
    return inserted;
  }

  private async dispatchInviteNotifications(campaignTitle: string, invitations: Array<{ id: string; influencerId: string }>) {
    if (invitations.length === 0) return;
    const rows = await this.db
      .select({ influencerId: schema.influencers.id, email: schema.users.email, fullName: schema.users.fullName })
      .from(schema.influencers)
      .innerJoin(schema.users, eq(schema.users.id, schema.influencers.userId))
      .where(inArray(schema.influencers.id, invitations.map((i) => i.influencerId)));
    const byInfluencer = new Map(rows.map((row) => [row.influencerId, row]));
    for (const invitation of invitations) {
      const row = byInfluencer.get(invitation.influencerId);
      if (!row) continue;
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

  async proposePrice(invitationId: string, net: number, actorUserId: string | null = null) {
    const [invitation] = await this.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitationId));
    if (!invitation) throw new NotFoundException('Invitation not found');
    await this.assertPriceCanBeNamed(invitation.campaignId);
    if (invitation.lateAddition) {
      throw new ConflictException({
        code: 'LATE_ADDITION_FIXED_PRICE',
        message: 'This participant was added after the cost was fixed, so the offered price is the price',
      });
    }
    // One counter, and it is hers to use once. Ahmed's answer on 2026-12-19: she accepts the offer or counters
    // it, the brand approves or rejects, and that is the whole negotiation - a second counter would be a
    // different lifecycle and a different screen.
    if (invitation.proposedAt !== null) {
      throw new ConflictException({
        code: 'COUNTER_OFFER_ALREADY_USED',
        message: 'This invitation has already carried a counter-offer: it can be accepted or rejected, not countered again',
      });
    }
    assertAgreementTransition(invitation.status as never, 'PRICED');
    const [updated] = await this.db
      .update(schema.invitations)
      .set({ status: 'PRICED', proposedNet: net, proposedAt: new Date(), updatedAt: new Date() })
      .where(eq(schema.invitations.id, invitationId))
      .returning();
    await this.notifications.emit(this.db, await priceProposedRows(this.db, invitationId, net));
    await this.auditInvitation({
      exec: this.db,
      invitation,
      action: 'INVITATION_PRICE_PROPOSED',
      actorUserId,
      from: { status: invitation.status, offerNet: invitation.offerNet },
      to: { status: updated.status, proposedNet: updated.proposedNet },
    });
    return updated;
  }

  /**
   * Whether a price can be named on this invitation at all.
   *
   * In kind is in kind: a gift or voucher campaign offers no amount any more than it can accept one, so there
   * is nothing to price and nothing to approve. The code stays GIFT_CAMPAIGN_HAS_NO_PRICE because clients
   * switch on it.
   *
   * **Cash with no offer is no longer a refusal.** It used to throw `NO_OFFER_TO_COUNTER`, which made an
   * invitation with no amount a dead end with two dead buttons: it could not be accepted (and #544 refuses
   * that, because an agreement worth nothing is not an agreement) and it could not be priced either. Ahmed's
   * answer, 22 December, from his own report on the phone: her number is **the offer**, not a counter, when
   * there is no offer to counter. It lands in PRICED with `proposedNet` set and the brand approves or rejects
   * it through the route that already exists - one honest path where there were none.
   *
   * The two changes are the pair that makes it work: #544 says you cannot accept an agreement worth nothing,
   * and this says you can name what it is worth.
   */
  private async assertPriceCanBeNamed(campaignId: string) {
    const [campaign] = await this.db
      .select({ compensation: schema.campaigns.compensation })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, campaignId));
    if (campaign && !offersCash(campaign.compensation)) {
      throw new ConflictException({
        code: 'GIFT_CAMPAIGN_HAS_NO_PRICE',
        message: 'This campaign pays in kind, so there is no amount to counter-offer',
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
    if (invitation.status !== 'PRICED') throw new ConflictException('This invitation carries no proposed price to approve');
    if (invitation.lateAddition) {
      throw new ConflictException({ code: 'LATE_ADDITION_FIXED_PRICE', message: 'A late addition completes only when its top-up is approved' });
    }
    await this.assertPriceCanBeNamed(campaignId);
    const staged: StagedPush[] = [];
    const updated = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(schema.invitations)
        .set({
          status: 'COMPLETED',
          priceApprovedAt: new Date(),
          acceptedAt: sql`coalesce(${schema.invitations.acceptedAt}, now())`,
          updatedAt: new Date(),
        })
        .where(eq(schema.invitations.id, invitationId))
        .returning();
      if (row) await this.settlements.accrue(tx as never, invitationId);
      await this.openAgreementThread(tx, invitationId, actorUserId);
      staged.push(...(await this.notifications.stage(tx, await priceApprovedRows(tx, invitationId))));
      return row;
    });
    await this.notifications.push(staged);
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
   * The brand says no to her counter.
   *
   * The invitation goes back to the offer it started from - her own rate - so she can still accept that, and the
   * counter stays on the row as the record of what she asked. A rejection is not a cancellation: the campaign
   * still wants her, at the price it offered.
   */
  async rejectPrice(ctx: BrandContext, campaignId: string, invitationId: string, actorUserId: string | null = null, note: string | null = null) {
    const [invitation] = await this.db
      .select()
      .from(schema.invitations)
      .where(and(eq(schema.invitations.id, invitationId), eq(schema.invitations.campaignId, campaignId)));
    if (!invitation) throw new NotFoundException('Invitation not found');
    if (invitation.status !== 'PRICED') {
      throw new ConflictException({ code: 'NO_COUNTER_TO_REJECT', message: 'This invitation carries no counter-offer to reject' });
    }
    const [updated] = await this.db
      .update(schema.invitations)
      .set({ status: 'PENDING', updatedAt: new Date() })
      .where(eq(schema.invitations.id, invitationId))
      .returning();
    await recordAudit(this.db, {
      scope: 'BRAND',
      organizationId: await this.organizationOf(ctx.brandId),
      actorUserId,
      actorKind: actorUserId ? 'USER' : 'SYSTEM',
      action: 'INVITATION_PRICE_REJECTED',
      subjectKind: 'INVITATION',
      subjectId: invitationId,
      from: { status: invitation.status, proposedNet: invitation.proposedNet },
      to: { status: updated?.status ?? 'PENDING', offerNet: invitation.offerNet },
      metadata: { campaignId, brandId: ctx.brandId, note },
    });
    return updated;
  }

  async acceptInvitation(invitationId: string, actorUserId: string | null = null) {
    const [invitation] = await this.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitationId));
    if (!invitation) throw new NotFoundException('Invitation not found');
    const late = invitation.lateAddition;
    assertAgreementTransition(invitation.status as never, late ? 'ACCEPTED' : 'COMPLETED');
    const [campaign] = await this.db
      .select({ deadline: schema.campaigns.invitationDeadline, compensation: schema.campaigns.compensation })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, invitation.campaignId));
    const deadline = campaign?.deadline ?? null;
    // The same rule the sweep applies, read from the same place (#440): the invitation's own expiry and the
    // campaign's deadline day. The deadline is a calendar day in the operating zone, so today is read in that
    // zone - read in UTC it was up to two hours behind between midnight and two, and a person answering just
    // after midnight was let through on a deadline that had already gone.
    const closed = invitationIsClosed({ now: new Date(), expiresAt: invitation.expiresAt, invitationDeadline: deadline });
    if (closed.closed) {
      throw new ConflictException(
        closed.reason === 'deadline'
          ? { code: 'INVITATION_DEADLINE_PASSED', message: 'The campaign stopped accepting invitations on ' + deadline }
          : { code: 'INVITATION_EXPIRED', message: 'This invitation expired on ' + (invitation.expiresAt?.toISOString() ?? 'its own date') },
      );
    }
    // The third door, and the last one that was open (#543). The brand's approval refuses a counter with no
    // offer behind it (`assertPriceCanBeNamed` refuses only in kind now) and the top-up refuses a late row with no price
    // (`LATE_ROW_HAS_NO_PRICE`), but acceptance read the status and the two clocks and never the amount. A
    // cash invitation stored with `offerNet: null` - every row written before 57a0905 priced a direct invite -
    // therefore completed an agreement that owes her nothing: `accrue` answers null for it and returns without
    // refusing, so nothing was written and nothing said so. She had agreed to do the work for free.
    //
    // The question asked here is the same one the ledger asks, through the same function, so the door and the
    // settlement cannot disagree about what an agreement is worth. In kind is not this: a gift or voucher
    // campaign offers no amount on purpose, and `offersCash` is the one place that distinction lives.
    if (campaign && offersCash(campaign.compensation) && agreedAmount(invitation) === null) {
      throw new ConflictException({
        code: 'INVITATION_HAS_NO_AMOUNT',
        message: 'العرض ده من غير مبلغ متفق عليه، فمفيش مبلغ هيتسجل باسمك لو قبلتيه. اطلبي السعر اللي يناسبك والبراند هيوافق عليه أو يرفضه.',
      });
    }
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
            sql`exists (select 1 from ${schema.campaigns} c where c.id = ${schema.invitations.campaignId} and c.status in (${sql.raw(late ? "'ACTIVE', 'AWAITING_PAYMENT'" : "'COLLECTING_RESPONSES', 'ACTIVE'")}))`,
          ),
        )
        .returning();
      if (row && !late) await this.settlements.accrue(tx as never, invitationId);
      if (row && !late) await this.openAgreementThread(tx, invitationId, actorUserId);
      if (row) {
        await this.auditInvitation({
          exec: tx,
          invitation: row,
          action: 'INVITATION_ACCEPTED',
          actorUserId,
          from: { status: invitation.status },
          to: { status: row.status, agreedNet: row.proposedNet ?? row.offerNet, ...(late ? { awaitingTopup: true } : {}) },
        });
      }
      return row;
    });
    if (!updated) {
      const [c] = await this.db
        .select({ status: schema.campaigns.status })
        .from(schema.campaigns)
        .where(eq(schema.campaigns.id, invitation.campaignId));
      throw new ConflictException({
        code: 'CAMPAIGN_NOT_ACTIVE',
        message: 'Campaign is not active',
        campaignStatus: c?.status ?? null,
      });
    }
    return updated;
  }

  private async openAgreementThread(exec: Executor, invitationId: string, createdByUserId: string | null) {
    const [row] = await exec
      .select({ brandId: schema.campaigns.brandId, influencerId: schema.invitations.influencerId })
      .from(schema.invitations)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(eq(schema.invitations.id, invitationId));
    if (!row) return;
    await this.chat.ensureBrandInfluencerThread(
      { brandId: row.brandId, influencerId: row.influencerId, createdByUserId },
      exec,
    );
  }

  async setInvitationStatus(invitationId: string, to: 'ACCEPTED' | 'DECLINED' | 'CANCELED' | 'COMPLETED', actorUserId: string | null = null) {
    const [invitation] = await this.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitationId));
    if (!invitation) throw new NotFoundException('Invitation not found');
    assertAgreementTransition(invitation.status as never, to);
    if (invitation.lateAddition && to === 'COMPLETED' && invitation.status !== 'COMPLETED') {
      throw new ConflictException({ code: 'LATE_ADDITION_NOT_PAID', message: 'This participant was added late and is completed only by an approved top-up' });
    }
    if (invitation.lateAddition && invitation.topupPaymentId && to === 'CANCELED') {
      throw new ConflictException({ code: 'LATE_ADDITION_IN_PAYMENT', message: 'A top-up covering this participant is awaiting review' });
    }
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
    if (to === 'CANCELED') {
      await this.settlements.void(this.db, invitationId, 'إلغاء المشاركة: لا مقابل عن زيارة أو اتفاق ملغى');
    }
    if (to === 'ACCEPTED' || to === 'DECLINED') {
      await this.notifications.emit(this.db, await invitationAnsweredRows(this.db, invitationId, to));
    }
    await this.auditInvitation({
      exec: this.db,
      invitation,
      action: `INVITATION_${to}`,
      actorUserId,
      from: { status: invitation.status, executionStatus: invitation.executionStatus },
      to: { status: updated.status, executionStatus: updated.executionStatus },
    });
    return updated;
  }
}
