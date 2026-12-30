import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { withInstants } from '../../common/instant.js';
import { DB, schema, type Db } from '../../db/db.js';
import { campaignStatus, coverageStatus } from '../../db/schema/enums.js';
import { CoveragesService } from '../coverages/coverages.service.js';
import { ReportsService } from '../reports/reports.service.js';
import { PLATFORMS } from './settings-shapes.js';

const rows = <T>(result: unknown): T[] => (((result as { rows?: T[] }).rows ?? result) as T[]);

/**
 * The two words the console puts on a client's row, as sets of real statuses.
 *
 * `live` is a campaign that is running - ACTIVE, or PAUSED and expected to resume. `finished` is one that will not
 * move again: COMPLETED, and CANCELED, because a campaign that was called off is over whatever the reason. A draft
 * is neither, which is why the two sets do not cover every status and are not meant to.
 *
 * These are the same two pairs #489 counts on the organization row, so the number the row shows and the list behind
 * its link are the same campaigns by construction rather than by two people agreeing.
 */
const STATUS_GROUPS: Record<string, readonly string[]> = {
  live: ['ACTIVE', 'PAUSED'],
  finished: ['COMPLETED', 'CANCELED'],
};

/** Every value the list accepts, so a refusal can name them instead of saying "invalid". */
export const CAMPAIGN_STATUS_VALUES = [...campaignStatus.enumValues, ...Object.keys(STATUS_GROUPS)] as const;


export const coverageReviewSchema = z.object({
  status: z.enum(['APPROVED', 'REVISION_REQUESTED', 'REJECTED']),
  feedback: z.string().max(2000).nullable().optional(),
});

@Injectable()
export class AdminCampaignsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly coverageReview: CoveragesService,
    private readonly reports: ReportsService,
  ) {}

  async campaigns(query: { status?: string; organizationId?: string; page: number; pageSize: number }) {
    const { page, pageSize } = query;
    // A token becomes the set it names; a real status is a set of one. Anything else is refused by the controller's
    // schema before it gets here - it used to be dropped here instead, which turned a filter that matched nothing
    // into a filter that matched everything while the screen still showed its chip.
    const statuses = query.status ? (STATUS_GROUPS[query.status] ?? [query.status]) : null;
    const organizationId = query.organizationId ?? null;
    // `true` when nothing was asked for, so the two queries keep one shape instead of branching around a predicate.
    const statusCondition =
      statuses === null
        ? sql`true`
        : sql`c.status::text = any(array[${sql.join(statuses.map((value) => sql`${value}`), sql`, `)}]::text[])`;
    if (organizationId) {
      const [organization] = rows<{ id: string }>(
        await this.db.execute(sql`select id from organizations where id = ${organizationId}::uuid`),
      );
      // Refused by name rather than answered with an empty page: an empty list is what a person reads as "this
      // client has no campaigns" when the id was mistyped, and the screen has no way to tell the two apart.
      if (!organization) {
        throw new NotFoundException({ code: 'ORGANIZATION_NOT_FOUND', message: `No organization with id ${organizationId}` });
      }
    }
    const [{ total }] = rows<{ total: number }>(
      await this.db.execute(sql`
        select count(*)::int as total from campaigns c join brands b on b.id = c.brand_id
        where (${statusCondition})
          and (${organizationId}::uuid is null or b.organization_id = ${organizationId}::uuid)
      `),
    );
    const items = rows(
      await this.db.execute(sql`
        select c.id, c.name, c.status, c.starts_on as "startsOn", c.ends_on as "endsOn", c.currency, c.budget,
          c.decision_reason as "decisionReason",
          b.name as "brandName", o.name as "organizationName",
          (select count(*)::int from invitations i where i.campaign_id = c.id) as "invitationCount",
          (select count(*)::int from coverages cv join invitations i on i.id = cv.invitation_id where i.campaign_id = c.id and cv.status = 'PENDING') as "pendingCoverages"
        from campaigns c join brands b on b.id = c.brand_id join organizations o on o.id = b.organization_id
        where (${statusCondition})
          and (${organizationId}::uuid is null or b.organization_id = ${organizationId}::uuid)
        order by c.created_at desc, c.id
        limit ${pageSize} offset ${(page - 1) * pageSize}
      `),
    );
    return { items, page, pageSize, total };
  }

  async campaign(id: string) {
    const [row] = rows<Record<string, unknown>>(
      await this.db.execute(sql`
        select c.id, c.code, c.name, c.status, c.decision_reason as "decisionReason",
          c.starts_on as "startsOn", c.ends_on as "endsOn", c.currency, c.budget, c.brief,
          c.landing_url as "landingUrl", c.payment_model as "paymentModel", c.compensation,
          c.amount_per_influencer as "amountPerInfluencer", c.created_at as "createdAt",
          b.name as "brandName", o.name as "organizationName",
          -- Who at the platform answers for this brand. It is the organization's, not the campaign's: one person is
          -- responsible for a client, and copying the name onto each campaign would leave every campaign carrying a
          -- manager who stopped being responsible for the client months ago. Read through the brand, so it is
          -- always the current one, and null when nobody has been assigned rather than an empty name.
          (select json_build_object('id', am.id, 'name', am.full_name, 'email', am.email)
            from users am where am.id = o.account_manager_user_id) as "accountManager",
          (select count(*)::int from invitations i where i.campaign_id = c.id) as "invitationCount",
          (select count(*)::int from coverages cv join invitations i on i.id = cv.invitation_id
            where i.campaign_id = c.id and cv.status = 'PENDING') as "pendingCoverages"
        from campaigns c join brands b on b.id = c.brand_id join organizations o on o.id = b.organization_id
        where c.id = ${id}::uuid
      `),
    );
    if (!row) throw new NotFoundException('Campaign not found');
    const types = rows<{ type: string }>(
      await this.db.execute(sql`select type from campaign_types where campaign_id = ${id}::uuid order by type`),
    ).map((entry) => entry.type);
    const branches = rows<{ id: string; name: string; city: string | null }>(
      await this.db.execute(sql`
        select br.id, br.name, br.city
        from campaign_branches cb join branches br on br.id = cb.branch_id
        where cb.campaign_id = ${id}::uuid
        order by br.name, br.id
      `),
    );
    // The countries the campaign runs in, read from its branches, which is the only place a campaign says where it is.
    // It is a list because the screen draws a list, and because "one country" is a rule of the create path rather than
    // a fact about the model: the day a campaign may span two, this read already answers both.
    const targetCountries = rows<{ code: string; name: string; nameEn: string | null }>(
      await this.db.execute(sql`
        select distinct br.country_code as "code", co.name_ar as "name", co.name_en as "nameEn"
        from campaign_branches cb join branches br on br.id = cb.branch_id
        left join countries co on co.code = br.country_code
        where cb.campaign_id = ${id}::uuid
        order by 1
      `),
    );
    // The platforms the campaign asks for, from the deliverables it was authored with. Not the platforms its work
    // arrived on: a campaign that has run for a week and one that launched this morning answer the same question the
    // same way, and the second one does not read as a campaign with no platforms. A campaign written before
    // deliverables existed answers with nothing, which is the truth about it rather than a guess from its coverages.
    //
    // Upper case, because a deliverable stores the wizard's own string ('instagram') and every other platform field in
    // this API speaks the enum's case ('INSTAGRAM'). One casing in the payload is what lets a screen match a chip
    // against the platform list it already has.
    const approvedPlatforms = rows<{ platform: string }>(
      await this.db.execute(sql`
        select distinct upper(d ->> 'platform') as platform
        from campaigns c, jsonb_array_elements(coalesce(c.deliverables, '[]'::jsonb)) d
        where c.id = ${id}::uuid and coalesce(d ->> 'platform', '') <> ''
        order by 1
      `),
    ).map((entry) => entry.platform);
    return {
      ...withInstants(row, ['createdAt']),
      targetCountries,
      approvedPlatforms,
      types,
      branches,
      topInfluencers: await this.reports.topInfluencers(id),
    };
  }

  async campaignInvitations(id: string) {
    const [campaign] = rows<{ id: string }>(
      await this.db.execute(sql`select id from campaigns where id = ${id}::uuid`),
    );
    if (!campaign) throw new NotFoundException('Campaign not found');
    const items = rows<Record<string, unknown>>(
      await this.db.execute(sql`
        select i.id, i.status, i.execution_status as "executionStatus",
          i.offer_net as "offerNet", i.accepted_at as "acceptedAt",
          i.visit_at as "visitAt", i.checked_in_at as "checkedInAt", i.expires_at as "expiresAt",
          i.created_at as "createdAt", i.deliverables,
          inf.id as "influencerId", inf.display_name as "influencerName",
          br.name as "branchName",
          (select count(*)::int from coverages cv where cv.invitation_id = i.id) as "coverageCount"
        from invitations i
        join influencers inf on inf.id = i.influencer_id
        left join branches br on br.id = i.branch_id
        where i.campaign_id = ${id}::uuid
        order by i.created_at desc, i.id
      `),
    );
    return {
      items: items.map((row) => withInstants(row, ['acceptedAt', 'visitAt', 'checkedInAt', 'expiresAt', 'createdAt'])),
      total: items.length,
    };
  }

  async coverages(query: { status?: string; platform?: string; influencerId?: string; campaignId?: string; page: number; pageSize: number }) {
    const { page, pageSize } = query;
    const filter = coverageStatus.enumValues.includes(query.status as never) ? query.status : 'PENDING';
    const platformFilter = PLATFORMS.includes(query.platform as never) ? query.platform : null;
    const influencer = query.influencerId ?? null;
    const campaign = query.campaignId ?? null;
    const [{ total }] = rows<{ total: number }>(
      await this.db.execute(sql`
        select count(*)::int as total from coverages cv
        join invitations ci on ci.id = cv.invitation_id
        where (${campaign}::uuid is null or ci.campaign_id = ${campaign}::uuid)
          and (${influencer}::uuid is null or ci.influencer_id = ${influencer}::uuid)
          and (${influencer}::uuid is not null or cv.status = ${filter}::coverage_status)
          and (${platformFilter}::text is null or cv.platform = ${platformFilter}::platform_key)
      `),
    );
    const items = rows(
      await this.db.execute(sql`
        select cv.id, cv.platform, cv.format, cv.url, cv.status, cv.feedback, cv.created_at as "createdAt",
          cv.reviewed_at as "reviewedAt",
          cv.views, cv.likes, cv.comments, cv.metrics_read_at as "metricsReadAt", cv.metrics_note as "metricsNote",
          cv.shares, cv.saves, cv.media_archive_status as "mediaArchiveStatus", cv.archived_at as "archivedAt",
          cv.archive_note as "archiveNote", cv.is_deleted_on_platform as "isDeletedOnPlatform",
          cv.deleted_detected_at as "deletedDetectedAt",
          exists (select 1 from coverages c2 where c2.supersedes_id = cv.id) as "superseded",
          inf.display_name as "influencerName", c.name as "campaignName", b.name as "brandName",
          br.name as "branchName"
        from coverages cv
        join invitations i on i.id = cv.invitation_id
        join influencers inf on inf.id = i.influencer_id
        join campaigns c on c.id = i.campaign_id
        join brands b on b.id = c.brand_id
        left join branches br on br.id = i.branch_id
        where (${campaign}::uuid is null or i.campaign_id = ${campaign}::uuid)
          and (${influencer}::uuid is null or i.influencer_id = ${influencer}::uuid)
          and (${influencer}::uuid is not null or cv.status = ${filter}::coverage_status)
          and (${platformFilter}::text is null or cv.platform = ${platformFilter}::platform_key)
        order by cv.created_at asc, cv.id
        limit ${pageSize} offset ${(page - 1) * pageSize}
      `),
    );
    return {
      items: items.map((row) =>
        withInstants(row as Record<string, unknown>, ['createdAt', 'reviewedAt', 'metricsReadAt', 'archivedAt', 'deletedDetectedAt']),
      ),
      page,
      pageSize,
      total,
    };
  }

  /** The archive of one coverage, for the moderation screen: the same read the brand and the portal get. */
  async coverageArchive(id: string) {
    return this.coverageReview.archiveOf(id);
  }

  async reviewCoverage(id: string, body: z.infer<typeof coverageReviewSchema>, reviewerId: string) {
    return this.coverageReview.reviewAsPlatform(id, { status: body.status, feedback: body.feedback ?? undefined }, reviewerId);
  }

  async recordCoverageMetrics(
    id: string,
    body: { views?: number | null; likes?: number | null; comments?: number | null; note?: string | null },
  ) {
    const [row] = await this.db
      .update(schema.coverages)
      .set({
        views: body.views ?? null,
        likes: body.likes ?? null,
        comments: body.comments ?? null,
        metricsReadAt: new Date(),
        metricsNote: body.note ?? null,
      })
      .where(eq(schema.coverages.id, id))
      .returning({
        id: schema.coverages.id,
        views: schema.coverages.views,
        likes: schema.coverages.likes,
        comments: schema.coverages.comments,
        metricsReadAt: schema.coverages.metricsReadAt,
        metricsNote: schema.coverages.metricsNote,
      });
    if (!row) throw new NotFoundException('Coverage not found');
    return row;
  }
}
