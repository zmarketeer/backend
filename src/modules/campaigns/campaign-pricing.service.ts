import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';
import { SettingsService } from '../platform/settings.service.js';
import { resolveRates, singleCountry, vatAmountFor, vatBase, type ResolvedRates } from './rates.js';
import { agreedAmount, type AgreedAmount } from './settlements.service.js';
import type { CampaignStatusValue } from './state.js';
import { offersCash } from './compensation.js';
import { priceInfluencers } from './invitation-pricing.js';

export function computeCost(input: { influencerCost: number; feeRateBp: number | null; vatAmount: number | null }): {
  influencerCost: number;
  serviceFee: number | null;
  vatAmount: number | null;
  totalDue: number | null;
} {
  if (input.feeRateBp === null) {
    return { influencerCost: input.influencerCost, serviceFee: null, vatAmount: input.vatAmount, totalDue: null };
  }
  const serviceFee = Math.round((input.influencerCost * input.feeRateBp) / 10_000);
  const totalDue = input.influencerCost + serviceFee + (input.vatAmount ?? 0);
  return { influencerCost: input.influencerCost, serviceFee, vatAmount: input.vatAmount, totalDue };
}

export function computeGiftCost(input: {
  participants: number;
  giftFeeAmount: number | null;
  vatRateBp: number | null;
}): { influencerCost: number; serviceFee: number; vatAmount: number | null; totalDue: number } {
  if (input.giftFeeAmount === null) {
    throw new BadRequestException({
      code: 'GIFT_FEE_NOT_SET',
      message: 'This country has no gift fee set, so a gift campaign cannot be priced here',
    });
  }
  const influencerCost = 0;
  const serviceFee = input.participants * input.giftFeeAmount;
  const vatAmount = vatAmountFor(vatBase({ influencerCost, serviceFee }), input.vatRateBp);
  return { influencerCost, serviceFee, vatAmount, totalDue: influencerCost + serviceFee + (vatAmount ?? 0) };
}

@Injectable()
export class CampaignPricingService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly settings: SettingsService,
  ) {}

  /**
   * Price a campaign the wizard has not saved yet.
   *
   * The wizard's fourth step draws the money box before a campaign row exists, so there is nothing to price
   * against. This answers the same question `priceCampaign` answers for a real one, from what the wizard
   * already knows - the branches it chose, the pay shape, and the influencers with their prices - and it
   * runs the same helpers (`resolveRates`, `computeCost`, `computeGiftCost`, `vatAmountFor`) so the preview
   * and the charge cannot disagree. A second copy of the arithmetic is how a brand gets quoted one number
   * and charged another.
   *
   * It writes nothing: no campaign, no invitation, no reservation. The only rows it touches are reads.
   *
   * The rates are read at the moment of the call - the country's fee and VAT as they stand, with the
   * global fee fallback - because those are settings that change, and a preview built on constants would
   * be a preview of last month's prices.
   */
  async quoteDraft(
    brandId: string,
    input: {
      branchIds: string[];
      compensation: string;
      paymentModel: string;
      amountPerInfluencer?: number | null;
      budget?: number | null;
      campaignTypes?: string[];
      influencerIds: string[];
    },
  ) {
    const wanted = [...new Set(input.branchIds)];
    if (wanted.length === 0) {
      throw new BadRequestException({ code: 'NO_BRANCH', message: 'A campaign is priced for the branches it runs in, and none was given' });
    }
    const branchRows = await this.db
      .select({ id: schema.branches.id, countryCode: schema.branches.countryCode })
      .from(schema.branches)
      .where(and(eq(schema.branches.brandId, brandId), inArray(schema.branches.id, wanted)));
    if (branchRows.length !== wanted.length) {
      throw new BadRequestException({
        code: 'BRANCH_NOT_YOURS',
        message: 'One of those branches is not this brand\'s, so a quote for it would price somebody else\'s campaign',
      });
    }
    let countryCode: string | null;
    try {
      countryCode = singleCountry(branchRows.map((row) => row.countryCode));
    } catch {
      throw new BadRequestException({
        code: 'CAMPAIGN_SPANS_COUNTRIES',
        message: 'The chosen branches are in more than one country, and a campaign is priced in one currency',
      });
    }
    const [country] = countryCode
      ? await this.db
          .select({
            countryCode: schema.countries.code,
            currency: schema.countries.currency,
            feeRateBp: schema.countries.feeRateBp,
            taxRateBp: schema.countries.taxRateBp,
            vatEnabled: schema.countries.vatEnabled,
            giftFeeAmount: schema.countries.giftFeeAmount,
          })
          .from(schema.countries)
          .where(eq(schema.countries.code, countryCode))
      : [];
    if (!country) {
      throw new BadRequestException({
        code: 'COUNTRY_NOT_CONFIGURED',
        message: 'The chosen branches have no country on the platform, so there is no rate to price them with',
      });
    }
    const global = await this.settings.get('billing');
    const rates = resolveRates(country, global.feeRateBp);

    // The influencers are priced by the code the invitations themselves run, so the preview and the offers
    // cannot disagree: same payment model, same post type, same rate lookup, same refusals.
    const rateType = input.campaignTypes && input.campaignTypes.length === 1 ? input.campaignTypes[0] : null;
    const { priced, refused } = await priceInfluencers(
      this.db,
      {
        paymentModel: input.paymentModel,
        amountPerInfluencer: input.amountPerInfluencer ?? null,
        currency: country.currency,
        compensation: input.compensation,
        rateType,
      },
      [...new Set(input.influencerIds)],
    );
    const participants = priced.length;
    const cash = offersCash(input.compensation);
    const dues = cash ? priced.reduce((total, row) => total + (row.offerNet ?? 0), 0) : 0;

    const common = {
      countryCode: rates.countryCode,
      currency: country.currency,
      compensation: input.compensation,
      paymentModel: input.paymentModel,
      participants,
      refused,
      budget: input.budget ?? null,
      dues,
      feeRateBp: null as number | null,
      feeRateSource: rates.feeRateSource,
      vatRateBp: rates.vatRateBp,
      // VAT is a state, not an amount: when the country does not charge it the portal omits the line, and a
      // zero there would say VAT was computed and came to nothing.
      vatApplicable: rates.vatRateBp !== null,
    };

    if (!cash) {
      if (rates.giftFeeAmount === null) {
        return { ...common, fee: null, vat: null, total: null, giftFeeAmount: null, priceable: false, reason: 'GIFT_FEE_NOT_SET' };
      }
      const gift = computeGiftCost({ participants, giftFeeAmount: rates.giftFeeAmount, vatRateBp: rates.vatRateBp });
      return { ...common, fee: gift.serviceFee, vat: gift.vatAmount, total: gift.totalDue, giftFeeAmount: rates.giftFeeAmount, priceable: true, reason: null };
    }

    const feeOnly = computeCost({ influencerCost: dues, feeRateBp: rates.feeRateBp, vatAmount: null });
    const vat = vatAmountFor(vatBase({ influencerCost: dues, serviceFee: feeOnly.serviceFee }), rates.vatRateBp);
    const amounts = computeCost({ influencerCost: dues, feeRateBp: rates.feeRateBp, vatAmount: vat });
    return {
      ...common,
      feeRateBp: rates.feeRateBp,
      fee: amounts.serviceFee,
      vat: amounts.vatAmount,
      total: amounts.totalDue,
      giftFeeAmount: null,
      // A country with no fee rate anywhere has no fee to quote, and the screen says so rather than drawing a
      // total built on a rate nobody set.
      priceable: rates.feeRateBp !== null,
      reason: rates.feeRateBp !== null ? null : 'FEE_RATE_NOT_SET',
    };
  }

  async campaignRates(campaignId: string): Promise<ResolvedRates> {
    const codes = await this.db
      .select({ countryCode: schema.branches.countryCode })
      .from(schema.campaignBranches)
      .innerJoin(schema.branches, eq(schema.branches.id, schema.campaignBranches.branchId))
      .where(eq(schema.campaignBranches.campaignId, campaignId));
    const countryCode = singleCountry(codes.map((r) => r.countryCode));
    const [country] = countryCode
      ? await this.db
          .select({
            countryCode: schema.countries.code,
            feeRateBp: schema.countries.feeRateBp,
            taxRateBp: schema.countries.taxRateBp,
            vatEnabled: schema.countries.vatEnabled,
            giftFeeAmount: schema.countries.giftFeeAmount,
          })
          .from(schema.countries)
          .where(eq(schema.countries.code, countryCode))
      : [];
    const global = await this.settings.get('billing');
    return resolveRates(country ?? null, global.feeRateBp);
  }

  async responsesClosed(campaignId: string): Promise<{ closed: boolean; openUntil: Date | null; unanswered: number }> {
    const rows = await this.db
      .select({ status: schema.invitations.status, expiresAt: schema.invitations.expiresAt })
      .from(schema.invitations)
      .where(and(eq(schema.invitations.campaignId, campaignId), eq(schema.invitations.lateAddition, false)));
    const now = Date.now();
    const answering = rows.filter((row) => !['COMPLETED', 'DECLINED', 'EXPIRED', 'CANCELED'].includes(row.status));
    const stillOpen = answering.filter((row) => !row.expiresAt || row.expiresAt.getTime() > now);
    const latestExpiry = rows
      .map((row) => row.expiresAt?.getTime() ?? null)
      .filter((at): at is number => at !== null)
      .sort((a, b) => b - a)[0];
    const everyoneAnswered = rows.length > 0 && answering.length === 0;
    const closed = stillOpen.length === 0 || everyoneAnswered;
    return { closed, openUntil: latestExpiry ? new Date(latestExpiry) : null, unanswered: stillOpen.length };
  }

  async influencerCost(campaignId: string) {
    const [campaign] = await this.db
      .select({ id: schema.campaigns.id, currency: schema.campaigns.currency, budget: schema.campaigns.budget })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, campaignId));
    if (!campaign) throw new NotFoundException('Campaign not found');
    const rows = await this.db
      .select({
        id: schema.invitations.id,
        offerNet: schema.invitations.offerNet,
        proposedNet: schema.invitations.proposedNet,
        priceApprovedAt: schema.invitations.priceApprovedAt,
        status: schema.invitations.status,
      })
      .from(schema.invitations)
      .where(and(eq(schema.invitations.campaignId, campaignId), eq(schema.invitations.lateAddition, false)));
    const agreed = rows
      .filter((row) => row.status === 'COMPLETED')
      .map((row) => agreedAmount(row))
      .filter((amount): amount is AgreedAmount => amount !== null);
    // A participant whose in-kind fee has already been charged is not a participant this receipt is
    // charging for: the count is what the fee is multiplied by, so counting her twice is charging twice.
    const accrued = await this.accruedParticipants(campaignId);
    const completed = rows.filter((row) => row.status === 'COMPLETED' && !accrued.has(row.id));
    return {
      campaignId,
      currency: campaign.currency,
      agreedInvitations: agreed.length,
      pendingInvitations: rows.filter((row) => ['PENDING', 'PRICED', 'ACCEPTED'].includes(row.status)).length,
      completedInvitations: completed.length,
      influencerCost: agreed.reduce((total, amount) => total + amount.amount, 0),
      budget: campaign.budget,
    };
  }

  /** The participants already charged the in-kind fee in this campaign, by invitation. */
  async accruedParticipants(campaignId: string): Promise<Set<string>> {
    const rows = await this.db
      .select({ invitationId: schema.campaignGiftFeeAccruals.invitationId })
      .from(schema.campaignGiftFeeAccruals)
      .where(eq(schema.campaignGiftFeeAccruals.campaignId, campaignId));
    return new Set(rows.map((row) => row.invitationId));
  }

  /**
   * Record the in-kind fee for each participant a payment covers.
   *
   * Called when the payment is approved, because that is when the fee becomes final. The unique key on
   * (campaign, participant) is what makes a second charge impossible rather than merely unlikely: a resubmitted
   * receipt that priced the same participant again writes nothing here and the conflict is swallowed only
   * because the row that already exists is the proof the fee was charged.
   */
  async recordGiftFeeAccruals(
    exec: Db,
    input: { campaignId: string; paymentId: string; invitationIds: string[]; amount: number | null; currency: string },
  ) {
    if (input.amount === null || input.invitationIds.length === 0) return 0;
    const written = await exec
      .insert(schema.campaignGiftFeeAccruals)
      .values(
        input.invitationIds.map((invitationId) => ({
          campaignId: input.campaignId,
          invitationId,
          paymentId: input.paymentId,
          amount: input.amount as number,
          currency: input.currency,
        })),
      )
      .onConflictDoNothing({ target: [schema.campaignGiftFeeAccruals.campaignId, schema.campaignGiftFeeAccruals.invitationId] })
      .returning({ id: schema.campaignGiftFeeAccruals.id });
    return written.length;
  }

  async costLines(campaignId: string) {
    const rows = await this.db
      .select({
        invitationId: schema.invitations.id,
        influencerId: schema.invitations.influencerId,
        displayName: schema.influencers.displayName,
        status: schema.invitations.status,
        offerNet: schema.invitations.offerNet,
        proposedNet: schema.invitations.proposedNet,
        priceApprovedAt: schema.invitations.priceApprovedAt,
      })
      .from(schema.invitations)
      .innerJoin(schema.influencers, eq(schema.influencers.id, schema.invitations.influencerId))
      .where(and(eq(schema.invitations.campaignId, campaignId), eq(schema.invitations.lateAddition, false)));
    return rows
      .filter((row) => row.status === 'COMPLETED')
      .map((row) => {
        const agreed = agreedAmount(row);
        return {
          invitationId: row.invitationId,
          influencerId: row.influencerId,
          displayName: row.displayName,
          amount: agreed?.amount ?? 0,
          basis: agreed?.basis ?? ('GIFT' as const),
          invitationStatus: row.status,
        };
      })
      .sort((a, b) => b.amount - a.amount);
  }

  async costRead(campaignId: string) {
    const cost = await this.influencerCost(campaignId);
    const lines = await this.costLines(campaignId);
    const lineTotal = lines.reduce((total, line) => total + line.amount, 0);
    const [campaign] = await this.db
      .select({ status: schema.campaigns.status, compensation: schema.campaigns.compensation })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, campaignId));
    if (!campaign) throw new NotFoundException('Campaign not found');
    const rates = await this.campaignRates(campaignId);
    const [latest] = await this.db
      .select()
      .from(schema.campaignPayments)
      .where(and(eq(schema.campaignPayments.campaignId, campaignId), eq(schema.campaignPayments.kind, 'CAMPAIGN')))
      .orderBy(desc(schema.campaignPayments.submittedAt))
      .limit(1);

    const common = {
      campaignId,
      campaignStatus: campaign.status as CampaignStatusValue,
      compensation: campaign.compensation,
      currency: cost.currency,
      agreedInvitations: cost.agreedInvitations,
      pendingInvitations: cost.pendingInvitations,
      budget: cost.budget,
      influencerCost: lineTotal,
      linesTotal: lineTotal,
      lines,
    };

    if (latest) {
      const source: 'country' | 'global' | 'unset' | 'stored' =
        latest.feeRateBp === rates.feeRateBp ? rates.feeRateSource : 'stored';
      return {
        ...common,
        feeRateBp: latest.feeRateBp,
        feeRateSource: source,
        feeAmount: latest.serviceFee,
        vatRateBp: latest.vatRateBp,
        vatAmount: latest.vatAmount,
        totalDue: latest.amount,
        // The receipt keeps the numbers it was charged on, not today's country setting: an in-kind campaign
        // that was paid reads back its own fee per participant and its own participant count. Null stays null -
        // a receipt written before these columns existed has an unknown basis, and answering 0 would claim it
        // was charged for nobody. Unknown and zero are different answers, and the screen shows the difference.
        giftFeeAmount: latest.giftFeeAmount ?? null,
        giftParticipants: latest.giftParticipants ?? null,
        source: 'payment' as const,
        paymentId: latest.id,
      };
    }

    // GIFT and VOUCHER both pay in kind: the influencer's cost is zero and the platform charges its fixed
    // fee per participant. One branch, asked once through offersCash(), so a voucher cannot grow a second.
    if (!offersCash(campaign.compensation)) {
      const gift =
        rates.giftFeeAmount === null
          ? null
          : computeGiftCost({ participants: cost.completedInvitations, giftFeeAmount: rates.giftFeeAmount, vatRateBp: rates.vatRateBp });
      return {
        ...common,
        influencerCost: 0,
        feeRateBp: rates.feeRateBp,
        feeRateSource: rates.feeRateSource,
        feeAmount: gift?.serviceFee ?? null,
        vatRateBp: rates.vatRateBp,
        vatAmount: gift?.vatAmount ?? null,
        totalDue: gift?.totalDue ?? null,
        giftFeeAmount: rates.giftFeeAmount,
        giftParticipants: cost.completedInvitations,
        source: 'provisional' as const,
        paymentId: null,
      };
    }

    const feeOnly = computeCost({ influencerCost: cost.influencerCost, feeRateBp: rates.feeRateBp, vatAmount: null });
    const vatAmount = vatAmountFor(
      vatBase({ influencerCost: cost.influencerCost, serviceFee: feeOnly.serviceFee }),
      rates.vatRateBp,
    );
    const amounts = computeCost({ influencerCost: cost.influencerCost, feeRateBp: rates.feeRateBp, vatAmount });
    return {
      ...common,
      feeRateBp: rates.feeRateBp,
      feeRateSource: rates.feeRateSource,
      feeAmount: amounts.serviceFee,
      vatRateBp: rates.vatRateBp,
      vatAmount: amounts.vatAmount,
      totalDue: amounts.totalDue,
      source: 'provisional' as const,
      paymentId: null,
    };
  }

  async priceCampaign(
    campaign: { id: string; budget: number | null; currency: string; compensation: string },
    costOverride?: { influencerCost: number; completedInvitations: number },
  ) {
    const rates = await this.campaignRates(campaign.id);
    const cost = costOverride ?? (await this.influencerCost(campaign.id));
    if (!offersCash(campaign.compensation)) {
      const gift =
        rates.giftFeeAmount === null
          ? null
          : computeGiftCost({
              participants: cost.completedInvitations,
              giftFeeAmount: rates.giftFeeAmount,
              vatRateBp: rates.vatRateBp,
            });
      return {
        influencerCost: 0,
        feeRateBp: null as number | null,
        feeRateSource: rates.feeRateSource,
        feeAmount: gift?.serviceFee ?? null,
        vatRateBp: rates.vatRateBp,
        vatAmount: gift?.vatAmount ?? null,
        totalDue: gift?.totalDue ?? null,
        giftFeeAmount: rates.giftFeeAmount,
        giftParticipants: cost.completedInvitations,
        budget: campaign.budget,
        currency: campaign.currency,
      };
    }
    if (rates.feeRateBp === null) {
      return {
        influencerCost: cost.influencerCost,
        feeRateBp: null as number | null,
        feeRateSource: rates.feeRateSource,
        feeAmount: null,
        vatRateBp: rates.vatRateBp,
        vatAmount: null,
        totalDue: null,
        giftFeeAmount: null,
        giftParticipants: 0,
        budget: campaign.budget,
        currency: campaign.currency,
      };
    }
    const feeOnly = computeCost({ influencerCost: cost.influencerCost, feeRateBp: rates.feeRateBp, vatAmount: null });
    const vatAmount = vatAmountFor(vatBase({ influencerCost: cost.influencerCost, serviceFee: feeOnly.serviceFee }), rates.vatRateBp);
    const amounts = computeCost({ influencerCost: cost.influencerCost, feeRateBp: rates.feeRateBp, vatAmount });
    return {
      influencerCost: amounts.influencerCost,
      feeRateBp: rates.feeRateBp,
      feeRateSource: rates.feeRateSource,
      feeAmount: amounts.serviceFee,
      vatRateBp: rates.vatRateBp,
      vatAmount: amounts.vatAmount,
      totalDue: amounts.totalDue,
      giftFeeAmount: null,
      giftParticipants: 0,
      budget: campaign.budget,
      currency: campaign.currency,
    };
  }
}
