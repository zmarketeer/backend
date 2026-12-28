import { BadRequestException, forwardRef, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { calendarDay } from '../../common/calendar-day.js';
import { withInstants } from '../../common/instant.js';
import { DB, type Db } from '../../db/db.js';
import { tierForBands } from '../influencers/tier.js';
import { influencerApprovalRows, influencerLicenceRows } from '../notifications/emitters.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { recordAudit } from './audit.service.js';
import { LICENSE_STATUSES } from './settings-shapes.js';
import { SettingsService } from './settings.service.js';

const rows = <T>(result: unknown): T[] => (((result as { rows?: T[] }).rows ?? result) as T[]);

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

    const where = sql`where (${q}::text is null or i.display_name ilike ${q})
          and (${license}::text is null or i.license_status = ${license}::license_status)
          and (${verified}::boolean is null or i.is_verified = ${verified})
          and (${approval}::text is null or i.approval_status = ${approval}::influencer_approval_status)
          and (${profile}::jsonb is null or i.content_profile @> ${profile}::jsonb)
          and (${platform}::text is null or exists (
            select 1 from influencer_accounts a where a.influencer_id = i.id and a.platform::text = ${platform}::text))
          and (${tier}::text is null or ${derivedTier} = ${tier}::text)
          and (${country}::text is null or i.country_code = ${country}::text)`;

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
    return {
      items: result.map(({ total: _t, ...rest }) =>
        withInstants(
          { ...rest, tier: tierForBands(bands, { followers: rest.tierFollowers as number, engagementRate: rest.engagementRate as number | null }) },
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
             from influencer_accounts a where a.influencer_id = i.id) as accounts
        from influencers i
        left join users u on u.id = i.user_id
        where i.id = ${id}::uuid
      `),
    );
    if (result.length === 0) throw new NotFoundException('Influencer not found');
    const bands = await this.settings.get('tiers');
    const row = result[0] as Record<string, unknown>;
    return withInstants(
      { ...row, tier: tierForBands(bands, { followers: row.tierFollowers as number, engagementRate: row.engagementRate as number | null }) },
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
