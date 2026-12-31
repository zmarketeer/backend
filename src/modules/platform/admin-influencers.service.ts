import { BadRequestException, forwardRef, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { calendarDay } from '../../common/calendar-day.js';
import { withInstants } from '../../common/instant.js';
import { DB, type Db } from '../../db/db.js';
import { bandForFollowers } from '../influencers/influencers.service.js';
import { tierForBands } from '../influencers/tier.js';
import { influencerApprovalRows, influencerLicenceRows } from '../notifications/emitters.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { recordAudit } from './audit.service.js';
import { LICENSE_STATUSES } from './settings-shapes.js';
import { bandsForPlatform, DEFAULT_BAND_PLATFORM, SettingsService } from './settings.service.js';

const rows = <T>(result: unknown): T[] => (((result as { rows?: T[] }).rows ?? result) as T[]);

/**
 * Her channel for the follower band, as one object: her largest verified channel, always.
 *
 * One band per person, independent of the list's filters. The band is drawn as one chip on a row with no platform
 * beside it, so a chip that changed when somebody narrowed the list by platform would read as the filter re-banding
 * her - a bug however well it is reasoned. The cost is that "who is نانو on Instagram specifically" is not a question
 * this list answers; the gain is a chip that means one thing.
 *
 * `order by followers desc, platform` makes the choice deterministic when two verified channels tie.
 */
const bandChannelSql = () => sql`(
  select json_build_object('platform', ch.platform, 'followers', ch.followers) as channel
  from (
    select a.platform::text as platform, max(a.followers) as followers
    from influencer_accounts a
    where a.influencer_id = i.id and a.status = 'VERIFIED'
    group by a.platform
    order by max(a.followers) desc, a.platform
    limit 1
  ) ch
)`;

/**
 * The band name her channel in play falls in, computed in SQL from the `followerBands` setting.
 *
 * It has to be the same answer `bandForFollowers` gives, or the filter and the field disagree - so it reproduces
 * that function exactly: the platform's own list, Instagram's where the platform has none, and the first band whose
 * range contains her, both ends inclusive.
 *
 * `order by e.ord` mirrors `find`'s first-match rather than deciding anything: the setting refuses overlapping bands,
 * so exactly one band can contain her and the order cannot change the answer. It is kept because a stored list that
 * predates that rule should still answer the way the function reads it.
 */
const bandNameSql = (bandsJson: string) => sql`(
  select b.band ->> 'name'
  from ${bandChannelSql()} ch
  cross join lateral (
    select e.band, e.ord
    from jsonb_array_elements(
      coalesce(
        ${bandsJson}::jsonb -> coalesce(ch.channel ->> 'platform', ${DEFAULT_BAND_PLATFORM}),
        ${bandsJson}::jsonb -> ${DEFAULT_BAND_PLATFORM},
        '[]'::jsonb
      )
    ) with ordinality as e(band, ord)
    where (ch.channel ->> 'followers')::numeric >= (e.band ->> 'minFollowers')::numeric
      and (e.band ->> 'maxFollowers' is null or (ch.channel ->> 'followers')::numeric <= (e.band ->> 'maxFollowers')::numeric)
    order by e.ord
    limit 1
  ) b
)`;

/**
 * The band object for a row's channel in play, through `bandForFollowers` - the one function that defines a band.
 *
 * The SQL above answers the same question for the filter. This answers it for the row, so the chip and the filter
 * come from one rule, and a test can hold the two against each other instead of trusting that they agree.
 */
const bandFromChannel = (followerBands: Parameters<typeof bandsForPlatform>[0], channel: unknown) => {
  if (channel === null || channel === undefined || typeof channel !== 'object') return null;
  const { platform, followers } = channel as { platform?: string | null; followers?: number | string | null };
  return bandForFollowers(
    bandsForPlatform(followerBands, platform ?? null),
    followers === null || followers === undefined ? null : Number(followers),
  );
};

export const APPROVAL_STATUSES = ['PENDING', 'APPROVED', 'REJECTED'] as const;

export const influencerPatchSchema = z
  .object({
    isVerified: z.boolean().optional(),
    isVisible: z.boolean().optional(),
    licenseStatus: z.enum(LICENSE_STATUSES).optional(),
    licenseNumber: z.string().max(64).nullable().optional(),
    licenseIssuer: z.string().max(120).nullable().optional(),
    licenseExpiresOn: calendarDay.nullable().optional(),
    licenseDocumentKey: z.string().max(300).nullable().optional(),
    hasLicense: z.boolean().optional(),
    licenseCategory: z.enum(['TRUSTED_INDIVIDUAL_A', 'ADVERTISING_COMPANY', 'INDEPENDENT_CONTENT']).nullable().optional(),
    hasRate: z.boolean().nullable().optional(),
    minVoucherValue: z.number().int().min(0).nullable().optional(),
    collaborationTypes: z.array(z.enum(['PAID_CAMPAIGNS', 'FIELD_VISITS', 'PRODUCT_SHIPPING', 'VOUCHERS'])).max(4).optional(),
    isActive: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export const influencerRejectSchema = z.object({
  reason: z.string().trim().min(3).max(500).optional(),
});

@Injectable()
export class AdminInfluencersService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly notifications: NotificationsService,
    @Inject(forwardRef(() => SettingsService)) private readonly settings: SettingsService,
  ) {}

  async influencers(
    query: {
      page: number;
      pageSize: number;
      q?: string;
      licenseStatus?: string;
      isVerified?: string;
      approvalStatus?: string;
      contentProfile?: string;
      platform?: string;
      tier?: string;
      countryCode?: string;
      followerBand?: string;
    },
  ) {
    const { page, pageSize } = query;
    const q = query.q?.trim() ? `%${query.q.trim()}%` : null;
    const license = LICENSE_STATUSES.includes(query.licenseStatus as never) ? query.licenseStatus : null;
    const verified = query.isVerified === 'true' ? true : query.isVerified === 'false' ? false : null;
    const approval = APPROVAL_STATUSES.includes(query.approvalStatus as never) ? query.approvalStatus : null;
    const profile = query.contentProfile === undefined ? null : JSON.stringify([query.contentProfile]);
    const platform = query.platform ?? null;
    const tier = query.tier?.trim() ? query.tier.trim() : null;
    // الفئة is computed at read time from the bands, not read from `influencers.tier`: that column was hand-set
    // and the tier function says so in as many words, so filtering it would answer with a label the screen never
    // shows. The predicate below is the same rule `tierForBands` applies - the highest band whose follower and
    // engagement floors are both met, and the least demanding band for a profile that meets none - so a filtered
    // count and the number of rows carrying that الفئة on screen are the same number.
    const bandsJson = JSON.stringify(await this.settings.get('tiers'));
    const bandSet = sql`jsonb_to_recordset(${bandsJson}::jsonb) as bd(name text, "minFollowers" numeric, "minEngagementRate" numeric)`;
    const verifiedFollowers = sql`(select coalesce(max(a.followers), 0) from influencer_accounts a where a.influencer_id = i.id and a.status = 'VERIFIED')`;
    const verifiedEngagement = sql`(select max(a.engagement_rate) from influencer_accounts a where a.influencer_id = i.id and a.status = 'VERIFIED')`;
    const derivedTier = sql`coalesce(
            (select bd.name from ${bandSet}
               where ${verifiedFollowers} >= bd."minFollowers" and coalesce(${verifiedEngagement}, 0) >= bd."minEngagementRate"
               order by bd."minFollowers" desc, bd."minEngagementRate" desc limit 1),
            (select bd.name from ${bandSet} order by bd."minFollowers" asc, bd."minEngagementRate" asc limit 1))`;
    // The filter upper-cases at the route, so this is the stored form. Null means nobody asked, which is not the
    // same as asking for a country with no rows - the count has to say zero for the second and everything for the
    // first.
    const country = query.countryCode ?? null;
    // A band name, answered by the same rule the row's own chip is drawn from - her largest verified channel, never
    // the platform filter. Unknown names are answered as "no rows" rather than dropped: the caller asked a question,
    // and silently returning everybody is the failure a filter that ignores its own parameter produces.
    const bandName = query.followerBand?.trim() ? query.followerBand.trim() : null;
    const followerBandsJson = JSON.stringify(await this.settings.get('followerBands'));

    const where = sql`where (${q}::text is null or i.display_name ilike ${q})
          and (${license}::text is null or i.license_status = ${license}::license_status)
          and (${verified}::boolean is null or i.is_verified = ${verified})
          and (${approval}::text is null or i.approval_status = ${approval}::influencer_approval_status)
          and (${profile}::jsonb is null or i.content_profile @> ${profile}::jsonb)
          and (${platform}::text is null or exists (
            select 1 from influencer_accounts a where a.influencer_id = i.id and a.platform::text = ${platform}::text))
          and (${tier}::text is null or ${derivedTier} = ${tier}::text)
          and (${country}::text is null or i.country_code = ${country}::text)
          and (${bandName}::text is null or ${bandNameSql(followerBandsJson)} = ${bandName}::text)`;

    const result = rows<Record<string, unknown>>(
      await this.db.execute(sql`
        select i.id, i.display_name as "displayName", i.country_code as "countryCode", i.city,
          i.bio, i.gender, i.birth_year as "birthYear",
          i.categories, i.content_profile as "contentProfile", i.is_verified as "isVerified",
          i.tier, i.license_status as "licenseStatus",
          i.license_number as "licenseNumber", i.rate_per_campaign_net as "ratePerCampaignNet",
          i.rate_currency as "rateCurrency", i.is_visible as "isVisible", i.created_at as "createdAt",
          i.approval_status as "approvalStatus", i.reviewed_at as "reviewedAt", i.rejection_reason as "rejectionReason",
          u.is_active as "isActive",
          (select coalesce(max(a.followers), 0) from influencer_accounts a where a.influencer_id = i.id) as followers,
          (select coalesce(max(a.followers), 0) from influencer_accounts a where a.influencer_id = i.id and a.status = 'VERIFIED') as "tierFollowers",
          (select max(a.engagement_rate) from influencer_accounts a where a.influencer_id = i.id and a.status = 'VERIFIED') as "engagementRate",
          (select coalesce(json_agg(json_build_object('platform', a.platform, 'handle', a.handle, 'followers', a.followers)), '[]'::json)
             from influencer_accounts a where a.influencer_id = i.id) as accounts,
          ${bandChannelSql()} as "bandChannel",
          count(*) over () as "total"
        from influencers i
        left join users u on u.id = i.user_id
        ${where}
        order by i.created_at desc, i.id
        limit ${pageSize} offset ${(page - 1) * pageSize}
      `),
    );
    const total =
      result.length || page === 1
        ? Number(result[0]?.total ?? 0)
        : rows<{ total: number }>(await this.db.execute(sql`select count(*)::int as total from influencers i ${where}`))[0].total;
    const bands = await this.settings.get('tiers');
    const followerBands = await this.settings.get('followerBands');
    return {
      items: result.map(({ total: _t, bandChannel, ...rest }) =>
        withInstants(
          {
            ...rest,
            tier: tierForBands(bands, { followers: rest.tierFollowers as number, engagementRate: rest.engagementRate as number | null }),
            followerBand: bandFromChannel(followerBands, bandChannel),
          },
          ['createdAt', 'reviewedAt'],
        ),
      ),
      total,
      page,
      pageSize,
    };
  }

  async influencerById(id: string) {
    const result = rows<Record<string, unknown>>(
      await this.db.execute(sql`
        select i.id, i.display_name as "displayName", i.country_code as "countryCode", i.city,
          i.bio, i.gender, i.birth_year as "birthYear",
          i.categories, i.content_profile as "contentProfile", i.is_verified as "isVerified",
          i.tier, i.license_status as "licenseStatus",
          i.license_number as "licenseNumber", i.rate_per_campaign_net as "ratePerCampaignNet",
          i.rate_currency as "rateCurrency", i.is_visible as "isVisible", i.created_at as "createdAt",
          i.approval_status as "approvalStatus", i.reviewed_at as "reviewedAt", i.rejection_reason as "rejectionReason",
          u.is_active as "isActive",
          (select coalesce(max(a.followers), 0) from influencer_accounts a where a.influencer_id = i.id) as followers,
          (select coalesce(max(a.followers), 0) from influencer_accounts a where a.influencer_id = i.id and a.status = 'VERIFIED') as "tierFollowers",
          (select max(a.engagement_rate) from influencer_accounts a where a.influencer_id = i.id and a.status = 'VERIFIED') as "engagementRate",
          (select coalesce(json_agg(json_build_object('platform', a.platform, 'handle', a.handle, 'followers', a.followers)), '[]'::json)
             from influencer_accounts a where a.influencer_id = i.id) as accounts,
          ${bandChannelSql()} as "bandChannel"
        from influencers i
        left join users u on u.id = i.user_id
        where i.id = ${id}::uuid
      `),
    );
    if (result.length === 0) throw new NotFoundException('Influencer not found');
    const bands = await this.settings.get('tiers');
    const followerBands = await this.settings.get('followerBands');
    const { bandChannel, ...row } = result[0] as Record<string, unknown>;
    return withInstants(
      {
        ...row,
        tier: tierForBands(bands, { followers: row.tierFollowers as number, engagementRate: row.engagementRate as number | null }),
        followerBand: bandFromChannel(followerBands, bandChannel),
      },
      ['createdAt', 'reviewedAt'],
    );
  }

  async updateInfluencer(id: string, patch: z.infer<typeof influencerPatchSchema>, actorUserId?: string) {
    const sets = this.buildInfluencerSetClauses(patch);
    if (sets.length === 0 && patch.isActive === undefined) throw new BadRequestException('Nothing to update');

    const accountActive = patch.isActive !== undefined ? await this.setInfluencerAccountActive(id, patch.isActive) : undefined;
    const before = await this.readInfluencerAuditSnapshot(id);
    const updated = await this.applyInfluencerColumnUpdates(id, sets);
    if (!updated) throw new NotFoundException('Influencer not found');

    await this.recordInfluencerUpdateAudit({ id, patch, before, updated, actorUserId });
    if (patch.licenseStatus !== undefined) {
      await this.notifications.emit(this.db, await influencerLicenceRows(this.db, id, patch.licenseStatus));
    }
    return {
      ...updated,
      collaborationTypes: parsePgTextArray(updated.collaborationTypes),
      ...(accountActive === undefined ? {} : { isActive: accountActive }),
    };
  }

  private buildInfluencerSetClauses(patch: z.infer<typeof influencerPatchSchema>): SQL[] {
    const sets: SQL[] = [];
    if (patch.isVerified !== undefined) sets.push(sql`is_verified = ${patch.isVerified}`);
    if (patch.isVisible !== undefined) sets.push(sql`is_visible = ${patch.isVisible}`);
    if (patch.licenseStatus !== undefined) sets.push(sql`license_status = ${patch.licenseStatus}::license_status`);
    if (patch.licenseNumber !== undefined) sets.push(sql`license_number = ${patch.licenseNumber}`);
    if (patch.licenseIssuer !== undefined) sets.push(sql`license_issuer = ${patch.licenseIssuer}`);
    if (patch.licenseExpiresOn !== undefined) sets.push(sql`license_expires_on = ${patch.licenseExpiresOn}`);
    if (patch.licenseDocumentKey !== undefined) sets.push(sql`license_document_key = ${patch.licenseDocumentKey}`);
    if (patch.hasLicense !== undefined) sets.push(sql`has_license = ${patch.hasLicense}`);
    if (patch.licenseCategory !== undefined) sets.push(sql`license_category = ${patch.licenseCategory}::license_category`);
    if (patch.hasRate !== undefined) sets.push(sql`has_rate = ${patch.hasRate}`);
    if (patch.minVoucherValue !== undefined) sets.push(sql`min_voucher_value = ${patch.minVoucherValue}`);
    if (patch.collaborationTypes !== undefined) {
      const values = patch.collaborationTypes.map((value) => sql`${value}::collaboration_type`);
      sets.push(sql`collaboration_types = ARRAY[${sql.join(values, sql`, `)}]::collaboration_type[]`);
    }
    return sets;
  }

  private async setInfluencerAccountActive(influencerId: string, isActive: boolean): Promise<boolean> {
    const [owner] = rows<{ userId: string | null }>(
      await this.db.execute(sql`select user_id as "userId" from influencers where id = ${influencerId}::uuid`),
    );
    if (!owner) throw new NotFoundException('Influencer not found');
    if (!owner.userId) throw new BadRequestException('هذا الملف بلا حساب دخول، فلا حالة حساب لتغييرها');
    await this.db.execute(sql`update users set is_active = ${isActive}, updated_at = now() where id = ${owner.userId}::uuid`);
    return isActive;
  }

  private async readInfluencerAuditSnapshot(id: string) {
    return rows<Record<string, unknown>>(
      await this.db.execute(sql`
        select is_verified as "isVerified", is_visible as "isVisible", license_status as "licenseStatus",
          license_number as "licenseNumber", license_issuer as "licenseIssuer",
          license_expires_on as "licenseExpiresOn", license_document_key as "licenseDocumentKey", tier
        from influencers where id = ${id}::uuid
      `),
    )[0];
  }

  private async applyInfluencerColumnUpdates(id: string, sets: SQL[]) {
    const cols = sql`id, display_name as "displayName", is_verified as "isVerified", is_visible as "isVisible",
      license_status as "licenseStatus", license_number as "licenseNumber",
      license_issuer as "licenseIssuer", license_expires_on as "licenseExpiresOn",
      license_document_key as "licenseDocumentKey",
      has_license as "hasLicense", license_category as "licenseCategory",
      has_rate as "hasRate", min_voucher_value as "minVoucherValue",
      collaboration_types as "collaborationTypes", tier`;
    const result =
      sets.length === 0
        ? await this.db.execute(sql`select ${cols} from influencers where id = ${id}::uuid`)
        : await this.db.execute(sql`update influencers set ${sql.join(sets, sql`, `)}, updated_at = now() where id = ${id}::uuid returning ${cols}`);
    return rows<Record<string, unknown>>(result)[0];
  }

  private async recordInfluencerUpdateAudit(input: {
    id: string;
    patch: z.infer<typeof influencerPatchSchema>;
    before: Record<string, unknown> | undefined;
    updated: Record<string, unknown>;
    actorUserId?: string;
  }) {
    const { id, patch, before, updated, actorUserId } = input;
    const action =
      patch.isVisible !== undefined && patch.isVisible !== before?.isVisible
        ? patch.isVisible
          ? 'INFLUENCER_SHOWN'
          : 'INFLUENCER_HIDDEN'
        : 'INFLUENCER_UPDATED';
    await recordAudit(this.db, {
      scope: 'PLATFORM',
      actorUserId: actorUserId ?? null,
      actorKind: actorUserId ? 'USER' : 'SYSTEM',
      action,
      subjectKind: 'INFLUENCER',
      subjectId: id,
      from: before ?? null,
      to: {
        isVerified: updated.isVerified,
        isVisible: updated.isVisible,
        licenseStatus: updated.licenseStatus,
        licenseNumber: updated.licenseNumber,
        ...(patch.isActive === undefined ? {} : { isActive: patch.isActive }),
      },
      metadata: { changed: Object.keys(patch) },
    });
  }

  async approveInfluencer(id: string, actorUserId?: string) {
    return this.decideInfluencer(id, 'APPROVED', null, actorUserId);
  }

  async rejectInfluencer(id: string, input: { reason?: string }, actorUserId?: string) {
    return this.decideInfluencer(id, 'REJECTED', input.reason?.trim() || null, actorUserId);
  }

  private async decideInfluencer(id: string, status: 'APPROVED' | 'REJECTED', reason: string | null, actorUserId?: string) {
    const before = rows<Record<string, unknown>>(
      await this.db.execute(sql`select approval_status as "approvalStatus", rejection_reason as "rejectionReason" from influencers where id = ${id}::uuid`),
    )[0];
    const updated = rows(
      await this.db.execute(sql`
        update influencers
        set approval_status = ${status}::influencer_approval_status,
            reviewed_at = now(),
            rejection_reason = ${reason},
            updated_at = now()
        where id = ${id}::uuid
        returning id, display_name as "displayName", country_code as "countryCode", city,
          is_visible as "isVisible", approval_status as "approvalStatus",
          reviewed_at as "reviewedAt", rejection_reason as "rejectionReason"
      `),
    );
    if (updated.length === 0) throw new NotFoundException('Influencer not found');
    await recordAudit(this.db, {
      scope: 'PLATFORM',
      actorUserId,
      action: status === 'APPROVED' ? 'INFLUENCER_APPROVED' : 'INFLUENCER_REJECTED',
      subjectKind: 'INFLUENCER',
      subjectId: id,
      from: before ?? null,
      to: { approvalStatus: status, rejectionReason: reason },
      metadata: {},
    });
    await this.notifications.emit(this.db, await influencerApprovalRows(this.db, id, status, reason));
    return updated[0];
  }
}

function parsePgTextArray(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw as string[];
  if (typeof raw === 'string') return raw.replace(/^\{|\}$/g, '').split(',').filter(Boolean);
  return [];
}
