import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import QRCode from 'qrcode';
import { and, asc, desc, eq, inArray, isNotNull, notInArray, sql } from 'drizzle-orm';
import { asHHMM, todayInOperatingZone, zonedVisitSlot } from '../../common/local-day.js';
import { DB, schema, type Db } from '../../db/db.js';
import { loadBranchWorkingHours } from '../brands/visit-windows.js';
import { narrowToCampaignWindows } from './campaign-visit-windows.js';
import { InfluencersService } from '../influencers/influencers.service.js';
import { SettingsService } from '../platform/settings.service.js';
import { CampaignsService } from './campaigns.service.js';
import { invitationIsClosed } from './invitation-window.js';
import { withLate } from './lateness.js';

const NOT_LIVE_CAMPAIGN_STATES = ['DRAFT', 'AWAITING_APPROVAL', 'AWAITING_PAYMENT'] as const;

export const ORG_RATING_TAGS = [
  { code: 'PUNCTUAL', label: 'التزام بالمواعيد' },
  { code: 'SMOOTH_CONTACT', label: 'تواصل سلس' },
  { code: 'CLEAR_BRIEF', label: 'وضوح البريف' },
  { code: 'GREAT_WELCOME', label: 'استقبال مميز' },
  { code: 'FAST_PAYMENT', label: 'سرعة الدفع' },
] as const;

/**
 * The deadline is a calendar day in the operating zone, so the day it is compared against comes from that same
 * calendar. Read in UTC it was up to two hours behind between midnight and two in the morning, so her list kept
 * saying PENDING for an offer whose campaign had already stopped taking answers - a person waiting on an answer
 * that could no longer come.
 */
function effectiveStatus<T extends { status: string; invitationDeadline?: string | null }>(rows: T[]): T[] {
  const today = todayInOperatingZone();
  return rows.map((row) =>
    row.status === 'PENDING' && row.invitationDeadline && row.invitationDeadline < today ? { ...row, status: 'EXPIRED' } : row,
  );
}

/**
 * The two facts the screen needs before its first render, decided here because the server already decides them.
 *
 * **What the invitation asks of her.** `offerNet` is null on an in-kind invitation and equally null on a cash
 * campaign with no offer, so the app was reading one state as the other and drawing a price field and «إرسال طلب
 * السعر» on a campaign whose only answer is the gift itself. The kind is projected from the campaign's compensation
 * here, in one place, rather than re-derived by whoever reads the payload - and it names all three kinds, because a
 * voucher is neither a gift nor a price.
 *
 * **Whether it can still be answered.** `invitationIsClosed` is the rule the accept path refuses with; the app had no
 * way to see it, so it drew accept and decline on invitations that could only come back `INVITATION_EXPIRED`. The
 * reason travels too, because the two refusals are two different sentences on the screen.
 *
 * A named kind rather than a boolean, and never a nullable that means "unknown": the screen has to act before it
 * renders, and unknown is not a state it can act on.
 */
/**
 * Which of the three kinds the invitation is, named for the screen.
 *
 * Not the same question as `offersCash`. That one answers whether money changes hands, and it must keep answering
 * GIFT and VOUCHER alike so the settlement and pricing paths move together. This one answers what she is being
 * offered, and a voucher is not a gift: the screen has terms to draw and a value to print. Collapsing VOUCHER into
 * GIFT told an invited influencer the offer was in kind and left her nothing to read about the thing itself.
 */
function compensationKindOf(compensation: string): 'CASH' | 'GIFT' | 'VOUCHER' {
  if (compensation === 'CASH') return 'CASH';
  return compensation === 'VOUCHER' ? 'VOUCHER' : 'GIFT';
}

function decisionFacts<
  T extends { expiresAt: Date | string | null; invitationDeadline: string | null; compensation: string },
>(rows: T[], now = new Date()) {
  return rows.map(({ compensation, ...row }) => {
    const closed = invitationIsClosed({
      now,
      expiresAt: row.expiresAt ? new Date(row.expiresAt) : null,
      invitationDeadline: row.invitationDeadline,
    });
    return {
      ...row,
      compensationKind: compensationKindOf(compensation),
      closedByExpiry: closed.reason === 'expiry',
      closedReason: closed.reason,
    };
  });
}

@Injectable()
export class InfluencerInvitationsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly influencers: InfluencersService,
    private readonly campaigns: CampaignsService,
    private readonly settings: SettingsService,
  ) {}

  private async withIndustryLabel<T extends { brandIndustry: string | null }>(rows: T[]) {
    const industries = await this.settings.get('industries');
    return rows.map((row) => ({ ...row, brandIndustryLabel: industries.find((i) => i.code === row.brandIndustry)?.labelAr ?? null }));
  }

  async list(userId: string) {
    const me = await this.influencers.requireByUserId(userId);
    const rows = await this.db
      .select({
        id: schema.invitations.id,
        status: schema.invitations.status,
        executionStatus: schema.invitations.executionStatus,
        offerNet: schema.invitations.offerNet,
        currency: schema.campaigns.currency,
        visitAt: schema.invitations.visitAt,
        expiresAt: schema.invitations.expiresAt,
        qrToken: schema.invitations.qrToken,
        couponCode: schema.invitations.couponCode,
        trackingCode: schema.invitations.trackingCode,
        clicks: schema.invitations.clicks,
        // What the campaign asked her for, copied onto the invitation when it was sent. The list carries it because
        // the card has to say what the work is before she opens anything; a card that only names the campaign makes
        // her open it to find out whether it is one Story or three.
        deliverables: schema.invitations.deliverables,
        campaignId: schema.campaigns.id,
        campaignName: schema.campaigns.name,
        brandName: schema.brands.name,
        brandIndustry: schema.brands.industry,
        campaignStatus: schema.campaigns.status,
        startsOn: schema.campaigns.startsOn,
        endsOn: schema.campaigns.endsOn,
        invitationDeadline: schema.campaigns.invitationDeadline,
        compensation: schema.campaigns.compensation,
        branchId: schema.invitations.branchId,
        branchCountry: schema.branches.countryCode,
        branchCity: schema.branches.city,
      })
      .from(schema.invitations)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .innerJoin(schema.brands, eq(schema.brands.id, schema.campaigns.brandId))
      .leftJoin(schema.branches, eq(schema.branches.id, schema.invitations.branchId))
      .where(and(eq(schema.invitations.influencerId, me.id), notInArray(schema.campaigns.status, [...NOT_LIVE_CAMPAIGN_STATES])))
      .orderBy(desc(schema.invitations.createdAt));
    const labelled = await this.withIndustryLabel(effectiveStatus(rows));
    const late = withLate(labelled, (await this.settings.get('visits')).noShowGraceHours);
    return decisionFacts(late);
  }

  async detail(userId: string, id: string) {
    const me = await this.influencers.requireByUserId(userId);
    const [row] = await this.db
      .select({
        id: schema.invitations.id,
        status: schema.invitations.status,
        executionStatus: schema.invitations.executionStatus,
        offerNet: schema.invitations.offerNet,
        currency: schema.campaigns.currency,
        visitAt: schema.invitations.visitAt,
        expiresAt: schema.invitations.expiresAt,
        qrToken: schema.invitations.qrToken,
        couponCode: schema.invitations.couponCode,
        trackingCode: schema.invitations.trackingCode,
        clicks: schema.invitations.clicks,
        campaignId: schema.campaigns.id,
        campaignName: schema.campaigns.name,
        campaignBrief: schema.campaigns.brief,
        // The same ask the list carries, on the screen where she decides. Read from the invitation, not the campaign:
        // the invitation is what she was sent, and a campaign edited afterwards must not rewrite what she agreed to.
        deliverables: schema.invitations.deliverables,
        // The brief she works to, read through the invitation rather than copied onto it: authored once on
        // the campaign, so a brand that fixes a typo fixes it for everyone including a late addition.
        campaignInstructions: schema.campaigns.contentInstructions,
        hashtags: schema.campaigns.hashtags,
        mentions: schema.campaigns.mentions,
        campaignStatus: schema.campaigns.status,
        startsOn: schema.campaigns.startsOn,
        endsOn: schema.campaigns.endsOn,
        invitationDeadline: schema.campaigns.invitationDeadline,
        compensation: schema.campaigns.compensation,
        // The voucher's terms as they stood when she was invited - read from the invitation, not the campaign.
        // The campaign's own columns would answer what the brand says today, and an accepted invitation has to keep
        // answering what she accepted. Read here rather than sent flat: they are one thing, and a reader given three
        // loose columns has to decide for itself whether they belong together.
        voucherName: schema.invitations.voucherName,
        voucherDescription: schema.invitations.voucherDescription,
        voucherValue: schema.invitations.voucherValue,
        brandName: schema.brands.name,
        brandIndustry: schema.brands.industry,
        branchId: schema.branches.id,
        branchName: schema.branches.name,
        branchAddress: schema.branches.address,
        branchCity: schema.branches.city,
        branchPhone: schema.branches.phone,
        branchLatitude: schema.branches.latitude,
        branchLongitude: schema.branches.longitude,
        branchIsActive: schema.branches.isActive,
        branchCountry: schema.branches.countryCode,
      })
      .from(schema.invitations)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .innerJoin(schema.brands, eq(schema.brands.id, schema.campaigns.brandId))
      .leftJoin(schema.branches, eq(schema.branches.id, schema.invitations.branchId))
      .where(and(eq(schema.invitations.id, id), eq(schema.invitations.influencerId, me.id)));
    if (!row) throw new NotFoundException('Invitation not found');

    const hours = row.branchId ? await loadBranchWorkingHours(this.db, row.branchId) : [];
    // The branch's windows, narrowed to the ones this campaign offers. Step one of the wizard lets the brand
    // tick which of the branch's windows the campaign uses; offering her the branch's whole week would hand her
    // times the brand never agreed to, and she would book into one of them.
    const windows = row.branchId
      ? await narrowToCampaignWindows(
          this.db,
          row.campaignId,
          row.branchId,
          await this.db
            .select()
            .from(schema.visitWindows)
            .where(eq(schema.visitWindows.branchId, row.branchId))
            .orderBy(asc(schema.visitWindows.dayOfWeek), asc(schema.visitWindows.startsAt)),
        )
      : [];
    const visitAvailability = await this.computeVisitAvailability(row.branchId, row.branchCountry, windows);

    /**
     * The branch's number, gated once for both places it is answered.
     *
     * `branch.phone` and the flat `branchPhone` are the same fact, and a screen that read the flat one while the
     * nested one was withheld would print a number the promise says is not hers yet. One value, computed once.
     */
    const branchPhone =
      (row.status === 'ACCEPTED' || row.status === 'COMPLETED') && row.visitAt ? row.branchPhone : null;
    const { qrToken, voucherName, voucherDescription, voucherValue, ...rest } = row;
    const [labelled] = await this.withIndustryLabel(effectiveStatus([rest]));
    const [late] = withLate([labelled], (await this.settings.get('visits')).noShowGraceHours);
    const [decided] = decisionFacts([late]);
    return {
      ...decided,
      /**
       * The voucher's own terms, as the invitation recorded them, and null when there is nothing to draw.
       *
       * Null on every other kind, and null again on a voucher campaign whose terms were never set: a screen testing
       * for a value must not be handed `{}` or an object of three nulls and print a blank voucher. One term set is
       * enough to draw, which is why the test is whether any of them arrived rather than whether all three did.
       */
      voucher:
        decided.compensationKind === 'VOUCHER' &&
        (voucherName !== null || voucherDescription !== null || voucherValue !== null)
          ? { name: voucherName, description: voucherDescription, value: voucherValue }
          : null,
      // The same gated number, for the flat field the row shape has always carried.
      branchPhone,
      // The token the QR above encodes, so the screen can print it beside the barcode. She is the one it is
      // for and the list already sends it to her; the detail omitting it was the defect, not a rule.
      qrToken,
      branch: row.branchId
        ? {
            id: row.branchId,
            name: row.branchName,
            address: row.branchAddress,
            city: row.branchCity,
            /**
             * The branch's own number, and only once she has a visit to attend.
             *
             * The screen promises it «بعد تأكيد الحجز وقبول العرض», and the promise is the condition: the number is
             * the reason she can reach the branch on the day, and it is not a number she may read while she is still
             * deciding whether to accept. So it is null unless the offer is agreed - ACCEPTED or COMPLETED - and a
             * visit has actually been booked. An accepted offer with no booking has no visit to attend, and a
             * pending one has not been accepted.
             *
             * The gate is the field's own value rather than a separate flag: a reader that forgot to check a flag
             * would still be handed a null.
             */
            phone: branchPhone,
            branchCountry: row.branchCountry,
            latitude: row.branchLatitude,
            longitude: row.branchLongitude,
            isActive: row.branchIsActive ?? true,
          }
        : null,
      hours: {
        opening: hours
          .filter((h) => h.kind === 'OPENING')
          .map(({ kind, dayOfWeek, isClosed, opensAt, closesAt }) => ({ kind, dayOfWeek, isClosed, opensAt, closesAt })),
      },
      visitWindows: windows.map((w) => ({
        id: w.id,
        dayOfWeek: w.dayOfWeek,
        startsAt: asHHMM(w.startsAt),
        endsAt: asHHMM(w.endsAt),
        maxVisitors: w.maxVisitors,
      })),
      visitAvailability,
      qrPng: qrToken ? await QRCode.toDataURL(qrToken, { margin: 1, width: 512, errorCorrectionLevel: 'M' }) : null,
    };
  }

  private async computeVisitAvailability(
    branchId: string | null,
    branchCountry: string | null,
    windows: (typeof schema.visitWindows.$inferSelect)[],
  ) {
    const availability: { date: string; dayOfWeek: number; startsAt: string; endsAt: string; remaining: number }[] = [];
    if (!branchId || !windows.length) return availability;
    const held = await this.db
      .select({ visitAt: schema.invitations.visitAt })
      .from(schema.invitations)
      .where(
        and(
          eq(schema.invitations.branchId, branchId),
          inArray(schema.invitations.status, ['VISIT_BOOKED', 'CHECKED_IN', 'CONTENT_SUBMITTED', 'PUBLISHED', 'COMPLETED']),
        ),
      );
    const now = zonedVisitSlot(branchCountry, new Date());
    for (let offset = 0; offset <= 7; offset += 1) {
      const day = offset === 0 ? now : zonedVisitSlot(branchCountry, new Date(Date.now() + offset * 86_400_000));
      for (const window of windows.filter((w) => w.dayOfWeek === day.dayOfWeek)) {
        if (offset === 0 && asHHMM(window.startsAt) <= now.hhmm) continue;
        const taken = held.filter((other) => {
          if (!other.visitAt) return false;
          const slot = zonedVisitSlot(branchCountry, new Date(other.visitAt));
          return slot.dateKey === day.dateKey && asHHMM(window.startsAt) <= slot.hhmm && slot.hhmm < asHHMM(window.endsAt);
        }).length;
        availability.push({
          date: day.dateKey,
          dayOfWeek: window.dayOfWeek,
          startsAt: asHHMM(window.startsAt),
          endsAt: asHHMM(window.endsAt),
          remaining: Math.max(0, window.maxVisitors - taken),
        });
      }
    }
    return availability;
  }

  async accept(userId: string, id: string) {
    const me = await this.influencers.requireByUserId(userId);
    const owned = await this.owned(me.id, id);
    return this.campaigns.acceptInvitation(owned.id, userId);
  }

  async proposePrice(userId: string, id: string, net: number) {
    const me = await this.influencers.requireByUserId(userId);
    const owned = await this.owned(me.id, id);
    return this.campaigns.proposePrice(owned.id, net, userId);
  }

  async decline(userId: string, id: string) {
    const me = await this.influencers.requireByUserId(userId);
    const owned = await this.owned(me.id, id);
    return this.campaigns.setInvitationStatus(owned.id, 'DECLINED', userId);
  }

  async book(userId: string, id: string, visitAt: Date) {
    const me = await this.influencers.requireByUserId(userId);
    const owned = await this.owned(me.id, id);
    return this.campaigns.bookVisit(owned.id, visitAt, userId);
  }

  async organization(userId: string, id: string) {
    const me = await this.influencers.requireByUserId(userId);
    const owned = await this.ownedOrganization(me.id, id);
    const industries = await this.settings.get('industries');

    const [allBranches, ratings, reviewRows, reviewCount, completedCampaigns, accounts] = await Promise.all([
      this.db
        .select({
          id: schema.branches.id,
          name: schema.branches.name,
          address: schema.branches.address,
          city: schema.branches.city,
          countryCode: schema.branches.countryCode,
          isActive: schema.branches.isActive,
        })
        .from(schema.branches)
        .where(eq(schema.branches.brandId, owned.brandId))
        .orderBy(asc(schema.branches.createdAt)),
      this.db
        .select({
          average: sql<number | null>`avg(${schema.organizationRatings.overall})`,
          count: sql<number>`count(*)::int`,
        })
        .from(schema.organizationRatings)
        .where(eq(schema.organizationRatings.organizationId, owned.organizationId)),
      this.db
        .select({
          rating: schema.organizationRatings.overall,
          comment: schema.organizationRatings.comment,
          showName: schema.organizationRatings.showName,
          createdAt: schema.organizationRatings.createdAt,
          authorName: schema.influencers.displayName,
          campaignTitle: schema.campaigns.name,
        })
        .from(schema.organizationRatings)
        .innerJoin(schema.influencers, eq(schema.influencers.id, schema.organizationRatings.influencerId))
        .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.organizationRatings.campaignId))
        .where(and(eq(schema.organizationRatings.organizationId, owned.organizationId), isNotNull(schema.organizationRatings.comment)))
        .orderBy(desc(schema.organizationRatings.createdAt))
        .limit(20),
      this.db
        .select({ count: sql<number>`count(*)::int` })
        .from(schema.organizationRatings)
        .where(and(eq(schema.organizationRatings.organizationId, owned.organizationId), isNotNull(schema.organizationRatings.comment))),
      this.db
        .select({ count: sql<number>`count(*)::int` })
        .from(schema.campaigns)
        .where(and(eq(schema.campaigns.brandId, owned.brandId), eq(schema.campaigns.status, 'COMPLETED'))),
      this.db
        .select({ platform: schema.organizationAccounts.platform, handle: schema.organizationAccounts.handle })
        .from(schema.organizationAccounts)
        .where(eq(schema.organizationAccounts.organizationId, owned.organizationId))
        .orderBy(asc(schema.organizationAccounts.platform), asc(schema.organizationAccounts.handle)),
    ]);

    const branchIds = allBranches.map((b) => b.id);
    const windows = branchIds.length
      ? await this.db
          .select({
            branchId: schema.visitWindows.branchId,
            day: schema.visitWindows.dayOfWeek,
            from: schema.visitWindows.startsAt,
            to: schema.visitWindows.endsAt,
          })
          .from(schema.visitWindows)
          .where(inArray(schema.visitWindows.branchId, branchIds))
          .orderBy(asc(schema.visitWindows.dayOfWeek), asc(schema.visitWindows.startsAt))
      : [];
    const hoursFor = (branchId: string) =>
      windows.filter((w) => w.branchId === branchId).map((w) => ({ day: w.day, from: asHHMM(w.from), to: asHHMM(w.to) }));

    const campaignBranch = allBranches.find((b) => b.id === owned.branchId) ?? null;
    const average = ratings[0]?.average;

    return {
      id: owned.organizationId,
      name: owned.organizationName,
      verified: Boolean(owned.isVerified),
      sectorLabel: industries.find((i) => i.code === owned.brandIndustry)?.labelAr ?? null,
      city: campaignBranch?.city ?? null,
      country: campaignBranch?.countryCode ?? null,
      about: owned.about,
      website: owned.website,
      rating: {
        average: average === null || average === undefined ? null : Math.round(Number(average) * 10) / 10,
        count: Number(ratings[0]?.count ?? 0),
        paymentCommitmentPct: null,
        completedCampaigns: Number(completedCampaigns[0]?.count ?? 0),
      },
      registry: owned.commercialRegister ? { status: 'RECORDED', label: owned.commercialRegister } : null,
      accounts: accounts.map((a) => ({ platform: a.platform, handle: a.handle })),
      branches: allBranches
        .filter((b) => b.isActive)
        .map((b) => ({
          id: b.id,
          name: b.name,
          address: b.address,
          hours: hoursFor(b.id),
          isCampaignBranch: b.id === owned.branchId,
        })),
      reviews: {
        count: Number(reviewCount[0]?.count ?? 0),
        items: reviewRows.map((row) => ({
          authorName: row.showName ? row.authorName : null,
          rating: row.rating,
          campaignTitle: row.campaignTitle,
          whenLabel: null,
          text: row.comment,
        })),
      },
    };
  }

  async orgRating(userId: string, id: string) {
    const me = await this.influencers.requireByUserId(userId);
    const owned = await this.ownedOrganization(me.id, id);
    const completed = owned.campaignStatus === 'COMPLETED';
    const [mine] = await this.db
      .select({
        id: schema.organizationRatings.id,
        overall: schema.organizationRatings.overall,
        clarity: schema.organizationRatings.clarity,
        welcome: schema.organizationRatings.welcome,
        reviewSpeed: schema.organizationRatings.reviewSpeed,
        tags: schema.organizationRatings.tags,
        comment: schema.organizationRatings.comment,
        showName: schema.organizationRatings.showName,
        createdAt: schema.organizationRatings.createdAt,
        updatedAt: schema.organizationRatings.updatedAt,
      })
      .from(schema.organizationRatings)
      .where(
        and(
          eq(schema.organizationRatings.organizationId, owned.organizationId),
          eq(schema.organizationRatings.campaignId, owned.campaignId),
          eq(schema.organizationRatings.influencerId, me.id),
        ),
      )
      .limit(1);
    return {
      canRate: completed,
      reason: completed ? null : 'التقييم متاح بعد إكمال الحملة',
      campaign: {
        organizationName: owned.organizationName,
        title: owned.campaignName,
        completedOn: completed ? owned.campaignEndsOn : null,
      },
      tags: ORG_RATING_TAGS.map((tag) => ({ code: tag.code, label: tag.label })),
      mine: mine ?? null,
    };
  }

  async rateOrganization(
    userId: string,
    id: string,
    body: {
      overall: number;
      clarity: number;
      welcome: number;
      reviewSpeed: number;
      tags: string[];
      comment: string | null;
      showName: boolean;
    },
  ) {
    const me = await this.influencers.requireByUserId(userId);
    const owned = await this.ownedOrganization(me.id, id);
    if (owned.campaignStatus !== 'COMPLETED') throw new ConflictException('التقييم متاح بعد إكمال الحملة');

    const [row] = await this.db
      .insert(schema.organizationRatings)
      .values({
        organizationId: owned.organizationId,
        campaignId: owned.campaignId,
        influencerId: me.id,
        overall: body.overall,
        clarity: body.clarity,
        welcome: body.welcome,
        reviewSpeed: body.reviewSpeed,
        tags: body.tags,
        comment: body.comment,
        showName: body.showName,
      })
      .onConflictDoUpdate({
        target: [schema.organizationRatings.organizationId, schema.organizationRatings.campaignId, schema.organizationRatings.influencerId],
        set: {
          overall: body.overall,
          clarity: body.clarity,
          welcome: body.welcome,
          reviewSpeed: body.reviewSpeed,
          tags: body.tags,
          comment: body.comment,
          showName: body.showName,
          updatedAt: new Date(),
        },
      })
      .returning();
    return row;
  }

  private async ownedOrganization(influencerId: string, invitationId: string) {
    const [row] = await this.db
      .select({
        invitationId: schema.invitations.id,
        branchId: schema.invitations.branchId,
        campaignId: schema.campaigns.id,
        campaignName: schema.campaigns.name,
        campaignStatus: schema.campaigns.status,
        campaignEndsOn: schema.campaigns.endsOn,
        brandId: schema.brands.id,
        brandIndustry: schema.brands.industry,
        organizationId: schema.organizations.id,
        organizationName: schema.organizations.name,
        commercialRegister: sql<string | null>`organizations.commercial_register`,
        about: sql<string | null>`organizations.about`,
        website: sql<string | null>`organizations.website`,
        isVerified: sql<boolean>`organizations.is_verified`,
      })
      .from(schema.invitations)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .innerJoin(schema.brands, eq(schema.brands.id, schema.campaigns.brandId))
      .innerJoin(schema.organizations, eq(schema.organizations.id, schema.brands.organizationId))
      .where(and(eq(schema.invitations.id, invitationId), eq(schema.invitations.influencerId, influencerId)))
      .limit(1);
    if (!row) throw new NotFoundException('Invitation not found');
    return row;
  }

  private async owned(influencerId: string, invitationId: string) {
    const [row] = await this.db
      .select({ id: schema.invitations.id })
      .from(schema.invitations)
      .innerJoin(schema.campaigns, eq(schema.campaigns.id, schema.invitations.campaignId))
      .where(
        and(
          eq(schema.invitations.id, invitationId),
          eq(schema.invitations.influencerId, influencerId),
          notInArray(schema.campaigns.status, [...NOT_LIVE_CAMPAIGN_STATES]),
        ),
      );
    if (!row) throw new NotFoundException('Invitation not found');
    return row;
  }
}
