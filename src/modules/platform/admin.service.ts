import { BadRequestException, ConflictException, ForbiddenException, forwardRef, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { DB, schema, type Db } from '../../db/db.js';
import { isoInstant, withInstants } from '../../common/instant.js';
import { CoveragesService } from '../coverages/coverages.service.js';
import { DEFAULT_BRANCH_NAME } from '../brands/brands.service.js';
import { campaignStatus, coverageStatus } from '../../db/schema/enums.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { recordAudit } from './audit.service.js';
import { influencerApprovalRows, influencerLicenceRows } from '../notifications/emitters.js';
import { SettingsService } from './settings.service.js';
import { SettlementsService } from '../campaigns/settlements.service.js';
import { BrandLedgerService } from '../wallet/brand-ledger.service.js';
import { ReportsService } from '../reports/reports.service.js';
import { tierForBands } from '../influencers/tier.js';

/**
 * How discovery can be ordered, in one place because two schemas and one service have to agree.
 *
 * `RECOMMENDED` is the default order and not a score: verified people first, then licensed, then reach.
 * The other four are what a brand asks for by name.
 */
// The taxonomy, the sort list and the two schemas live in `settings-shapes.ts`, which imports nothing
// from this file: settings needs them, and settings importing admin here would close a cycle that
// resolves to an undefined provider at boot. Re-exported so existing importers keep working.
import { LICENSE_STATUSES, PLATFORMS } from './settings-shapes.js';
export {
  CATEGORIES,
  CONTENT_PROFILES,
  DISCOVERY_SORTS,
  GENDERS,
  LICENSE_STATUSES,
  PLATFORMS,
  matrixSchema,
  taxonomySchema,
} from './settings-shapes.js';

export const influencerPatchSchema = z
  .object({
    isVerified: z.boolean().optional(),
    isVisible: z.boolean().optional(),
    licenseStatus: z.enum(LICENSE_STATUSES).optional(),
    licenseNumber: z.string().max(64).nullable().optional(),
  licenseIssuer: z.string().max(120).nullable().optional(),
  licenseExpiresOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  licenseDocumentKey: z.string().max(300).nullable().optional(),
  hasLicense: z.boolean().optional(),
  licenseCategory: z.enum(['TRUSTED_INDIVIDUAL_A', 'ADVERTISING_COMPANY', 'INDEPENDENT_CONTENT']).nullable().optional(),
  hasRate: z.boolean().optional(),
  minVoucherValue: z.number().int().min(0).nullable().optional(),
  collaborationTypes: z.array(z.enum(['PAID_CAMPAIGNS', 'FIELD_VISITS', 'PRODUCT_SHIPPING', 'VOUCHERS'])).max(4).optional(),
    // The login account behind the profile. Kept on the profile's patch rather than on a second route
    // because the console's row is the profile: one switch, one row, one truth in users.is_active.
    isActive: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export const APPROVAL_STATUSES = ['PENDING', 'APPROVED', 'REJECTED'] as const;

/** A refusal carries the reason the influencer is shown, because a silent no tells her nothing. */
export const influencerRejectSchema = z.object({
  reason: z.string().trim().min(3).max(500).optional(),
});

export const coverageReviewSchema = z.object({
  status: z.enum(['APPROVED', 'REVISION_REQUESTED', 'REJECTED']),
  feedback: z.string().max(2000).nullable().optional(),
});

export const pageQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

/**
 * The organization list's three filters. Each one is a condition on the same two statements (the count
 * and the page) so the total is always the count of the set the page was cut from.
 *
 * `q` is a search box, so an empty value means "no filter" rather than a 400: a cleared input still
 * sends the parameter. `countryCode` and `industry` come from dropdowns whose values are real
 * (`/v1/admin/countries` and `/v1/admin/industries`), so an unknown value is an empty list, not an error.
 * There is no status filter because an organization has no status: no column, no suspension concept.
 */
export const organizationQuerySchema = pageQuerySchema.extend({
  q: z.string().trim().max(120).optional(),
  countryCode: z.string().trim().length(2).optional(),
  industry: z.string().trim().max(64).optional(),
});

/**
 * The download takes the same three filters as the list and neither of its paging fields: the file is
 * every matching row, so a `page` in the query string is not a thing it could honour. Derived from the
 * list's schema so a filter added to one cannot go missing from the other.
 */
export const organizationExportQuerySchema = organizationQuerySchema.omit({ page: true, pageSize: true });

const rows = <T>(result: unknown): T[] => (((result as { rows?: T[] }).rows ?? result) as T[]);

/**
 * The columns of the clients export, in one place: the route, the file and the test all read this list,
 * so changing what a download contains is one edit rather than three that can disagree. The headers are
 * the field names until the design's header row arrives; the design owns the words, this owns the shape.
 */
/**
 * The header row a person reads, in the same Arabic the console uses for these columns, because the file
 * is opened by an Arabic-speaking operator and a header is read, not parsed. Nothing in any of the four
 * apps parses these names: the console has no export button, and the one test that pins the row compares
 * it against this list rather than against a second copy of the words.
 */
export const ORGANIZATION_EXPORT_COLUMNS = [
  { key: 'id', header: 'المعرّف' },
  { key: 'name', header: 'اسم المؤسسة' },
  // An organization carries no sector of its own: the brand does. A client with brands in two sectors
  // gets both in the cell rather than one of them picked silently.
  { key: 'sector', header: 'القطاع' },
  // Country and city hang off branches for the same reason, so a client trading in two countries shows
  // both. These are the values a person typed, not a code translated for a screen.
  { key: 'country', header: 'الدولة' },
  { key: 'city', header: 'المدينة' },
  { key: 'brandCount', header: 'عدد العلامات' },
  { key: 'branchCount', header: 'الفروع' },
  // Everyone with access to the organization's brands, the owner included, each person once.
  { key: 'teamCount', header: 'أعضاء الفريق' },
  // ISO 8601 in UTC, so a spreadsheet sorts it as a date instead of as text in the reader's locale.
  { key: 'createdAt', header: 'تاريخ التسجيل' },
] as const;

/**
 * One CSV cell. A comma, a quote or a newline inside a value is what turns a file into two columns or
 * two rows, so a value carrying any of them is quoted and its own quotes doubled. A date is written as
 * an ISO instant; anything else that is not a string or number is left empty rather than guessed at.
 */
function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = value instanceof Date ? value.toISOString() : typeof value === 'object' ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

@Injectable()
export class AdminService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly coverageReview: CoveragesService,
    private readonly notifications: NotificationsService,
    // Settings imports this file's taxonomy constants, so the two modules point at each other. forwardRef
    // keeps that a wiring detail instead of a provider that resolves to undefined at boot.
    @Inject(forwardRef(() => SettingsService)) private readonly settings: SettingsService,
    private readonly ledger: SettlementsService,
    private readonly brandLedger: BrandLedgerService,
    private readonly reports: ReportsService,
  ) {}

  /** One campaign's settlement ledger for the platform view. A campaign that does not exist is a 404. */
  async settlements(campaignId: string) {
    const ledger = await this.ledger.forCampaign(campaignId);
    if (!ledger) throw new NotFoundException('Campaign not found');
    return ledger;
  }

  /**
   * Marks a payable settlement paid, and writes the audit row in the same transaction as the money.
   *
   * One row, one payment: only a PAYABLE row is matched, so a second attempt is a conflict rather than
   * a second payment, and an ACCRUED row is refused until the execution axis makes it payable.
   */
  async markSettlementPaid(settlementId: string, adminUserId: string, input: { paymentReference: string | null }) {
    // Eligibility is derived again before the transaction opens, so a stored PAYABLE that the data no longer
    // supports is refused with a reason and an audit row instead of being paid and reconciled later.
    await this.ledger.assertPayable(settlementId);
    return this.db.transaction(async (tx) => {
      const [before] = await tx
        .select({
          status: schema.settlements.status,
          invitationId: schema.settlements.invitationId,
          amount: schema.settlements.amount,
          currency: schema.settlements.currency,
        })
        .from(schema.settlements)
        .where(eq(schema.settlements.id, settlementId));
      if (!before) throw new NotFoundException('Settlement not found');
      const row = await this.ledger.markPaid(tx as unknown as Db, settlementId, {
        paidByUserId: adminUserId,
        paymentReference: input.paymentReference,
      });
      if (!row) {
        throw new ConflictException({
          code: 'SETTLEMENT_NOT_PAYABLE',
          message: `This settlement is ${before.status}; only a PAYABLE row can be paid`,
          status: before.status,
        });
      }
      await recordAudit(tx as unknown as Db, {
        scope: 'PLATFORM',
        actorUserId: adminUserId,
        action: 'SETTLEMENT_PAID',
        subjectKind: 'SETTLEMENT',
        subjectId: settlementId,
        from: { status: before.status },
        to: { status: 'PAID', amount: row.amount, currency: row.currency },
        metadata: { invitationId: before.invitationId, paymentReference: input.paymentReference },
      });
      return row;
    });
  }

  /**
   * Voids a settlement that will never be paid, with the reason a person reads, and the audit row in the
   * same transaction. A paid row is refused here: after payment a correction is a reversal, not an edit.
   */
  async voidSettlement(settlementId: string, adminUserId: string, input: { reason: string }) {
    return this.db.transaction(async (tx) => {
      const [before] = await tx
        .select({
          status: schema.settlements.status,
          invitationId: schema.settlements.invitationId,
          amount: schema.settlements.amount,
          currency: schema.settlements.currency,
        })
        .from(schema.settlements)
        .where(eq(schema.settlements.id, settlementId));
      if (!before) throw new NotFoundException('Settlement not found');
      const row = await this.ledger.voidById(tx as unknown as Db, settlementId, input.reason);
      if (!row) {
        throw new ConflictException({
          code: 'SETTLEMENT_NOT_VOIDABLE',
          message: `This settlement is ${before.status}; a paid row is corrected by a reversal, not a void`,
          status: before.status,
        });
      }
      // The money goes back to the brand's wallet now, not at the campaign's close: the row stopped being
      // owed at this moment, and a wallet that only learns about it weeks later is a wallet that lies.
      await this.brandLedger.creditReturn(tx as unknown as Db, {
        settlementId,
        reason: `إلغاء مستحق: ${input.reason}`,
        actorUserId: adminUserId,
      });
      await recordAudit(tx as unknown as Db, {
        scope: 'PLATFORM',
        actorUserId: adminUserId,
        action: 'SETTLEMENT_VOIDED',
        subjectKind: 'SETTLEMENT',
        subjectId: settlementId,
        from: { status: before.status },
        to: { status: 'VOID', reason: input.reason },
        metadata: { invitationId: before.invitationId, amount: before.amount, currency: before.currency },
      });
      return row;
    });
  }

  /**
   * Reverses a payment. The paid row is never edited; a new PAYABLE row owes the same amount again, and
   * the reason is on the audit row written in the same transaction.
   */
  async reverseSettlement(settlementId: string, adminUserId: string, input: { reason: string }) {
    return this.db.transaction(async (tx) => {
      const result = await this.ledger.reverse(tx as unknown as Db, settlementId);
      if (result.kind === 'NOT_FOUND') throw new NotFoundException('Settlement not found');
      if (result.kind === 'NOT_PAID') {
        throw new ConflictException({
          code: 'SETTLEMENT_NOT_PAID',
          message: `This settlement is ${result.status}; only a PAID row can be reversed`,
          status: result.status,
        });
      }
      if (result.kind === 'ALREADY_REVERSED') {
        throw new ConflictException({ code: 'SETTLEMENT_ALREADY_REVERSED', message: 'This payment was already reversed', reversalId: result.id });
      }
      await recordAudit(tx as unknown as Db, {
        scope: 'PLATFORM',
        actorUserId: adminUserId,
        action: 'SETTLEMENT_REVERSED',
        subjectKind: 'SETTLEMENT',
        subjectId: result.row.id,
        from: { status: 'PAID', settlementId: result.original.id },
        to: { status: 'PAYABLE', amount: result.row.amount, currency: result.row.currency },
        metadata: { reason: input.reason, reversalOfId: result.original.id, invitationId: result.original.invitationId },
      });
      return result.row;
    });
  }

  /**
   * The devices one account has registered for push.
   *
   * Push questions kept coming back as guesses: a notification that never arrived looked identical to one that
   * was never sent, because the only trace was a log line inside the container. This answers the first half
   * directly - whether the account has anywhere to send to - and says in words when it has none, because an
   * empty list on its own reads as a failed request.
   *
   * No token value: an operator needs to know a device exists, not to hold somebody's push address.
   */
  async userDevices(userId: string) {
    const [user] = await this.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.id, userId));
    if (!user) throw new NotFoundException('User not found');
    const rows = await this.db
      .select({
        id: schema.deviceTokens.id,
        platform: schema.deviceTokens.platform,
        registeredAt: schema.deviceTokens.createdAt,
        lastSeenAt: schema.deviceTokens.lastSeenAt,
      })
      .from(schema.deviceTokens)
      .where(and(eq(schema.deviceTokens.userId, userId), isNull(schema.deviceTokens.revokedAt)))
      .orderBy(desc(schema.deviceTokens.lastSeenAt));
    return {
      userId,
      devices: rows,
      // Said in words rather than left as an empty array: no device means no push can arrive, and that is an
      // answer, not the absence of one.
      note: rows.length === 0 ? 'لا يوجد جهاز مسجّل لهذا الحساب، فلن يصل أي إشعار حتى يسجّل التطبيق جهازه.' : null,
    };
  }

  async stats() {
    const [row] = rows<Record<string, number>>(
      await this.db.execute(sql`
        select
          (select count(*)::int from organizations) as organizations,
          (select count(*)::int from brands) as brands,
          (select count(*)::int from branches where is_active) as active_branches,
          (select count(*)::int from influencers) as influencers,
          (select count(*)::int from influencers where is_verified) as verified_influencers,
          (select count(*)::int from influencers where license_status = 'VERIFIED') as licensed_influencers,
          (select count(*)::int from campaigns where status = 'ACTIVE') as active_campaigns,
          (select count(*)::int from invitations) as invitations,
          (select count(*)::int from coverages where status = 'PENDING') as pending_coverages,
          -- Self signup puts a profile here until an operator approves or refuses it.
          (select count(*)::int from influencers where approval_status = 'PENDING') as pending_influencers,
          -- Verification is its own request now. An unverified profile is not a waiting request: it may
          -- never have asked, or it may have been refused. The tile counts the queue it names.
          (select count(*)::int from verification_requests where status = 'PENDING') as pending_verifications
      `),
    );
    return row;
  }

  /**
   * The three counts the reports screen opens with, computed where the data is rather than by filtering a
   * list on the client, so the screen and the server cannot disagree about them.
   *
   * `accepted` counts invitations sitting at or past ACCEPTED in the progression: ACCEPTED, PRICED,
   * VISIT_BOOKED, CHECKED_IN, CONTENT_SUBMITTED, PUBLISHED, COMPLETED. That is a reading of where the row
   * is now, not a record of an event, and the two differ in one case worth naming: an invitation the brand
   * accepted and then canceled keeps the single status CANCELED, so it counts as sent and not accepted. A
   * real acceptance rate needs an accepted_at instant written when the status first moves; until that
   * exists this number is the best the row can honestly say, and it is not a percentage on its own.
   *
   * `sent` is every invitation ever created, expired and declined included: they were sent and not
   * accepted, which is exactly what a denominator is for.
   */
  async reportsSummary() {
    const [row] = rows<{ completedCampaigns: number; sent: number; accepted: number }>(
      await this.db.execute(sql`
        select
          -- Campaigns that reached their own COMPLETED status, not invitations that were fulfilled. The
          -- discovery sort named COMPLETED_CAMPAIGNS counts the other thing: one influencer's invitations
          -- at COMPLETED. Two different measures share the phrase, so this one is stated where it is read.
          (select count(*)::int from campaigns where status = 'COMPLETED') as "completedCampaigns",
          (select count(*)::int from invitations) as sent,
          (select count(*)::int from invitations where status in (
            'ACCEPTED', 'PRICED', 'VISIT_BOOKED', 'CHECKED_IN', 'CONTENT_SUBMITTED', 'PUBLISHED', 'COMPLETED'
          )) as accepted
      `),
    );
    return { completedCampaigns: row.completedCampaigns, invitations: { sent: row.sent, accepted: row.accepted } };
  }

  /**
   * Platform staff, one page.
   *
   * `lastSessionAt` is derived and its name says so: the platform has no last-seen column, so this is
   * the newest refresh token the person was issued. A session that has since expired or been revoked
   * still counts as a sign-in, and nothing here claims anyone is online now. It is null for someone who
   * has never signed in, which is a different fact from a date and is not filled in with one.
   */
  async staff(query: { page: number; pageSize: number }) {
    const [{ total }] = rows<{ total: number }>(
      await this.db.execute(sql`select count(*)::int as total from users where role = 'PLATFORM_ADMIN'`),
    );
    const items = rows(
      await this.db.execute(sql`
        select u.id, u.full_name as "fullName", u.email, u.role, u.is_active as "isActive",
          u.created_at as "createdAt",
          (select max(rt.created_at) from refresh_tokens rt where rt.user_id = u.id) as "lastSessionAt"
        from users u
        where u.role = 'PLATFORM_ADMIN'
        -- The founding account first, then by id so a page boundary is stable.
        order by u.created_at asc, u.id
        limit ${query.pageSize} offset ${(query.page - 1) * query.pageSize}
      `),
    );
    return {
      items: items.map((row) => withInstants(row as Record<string, unknown>, ['createdAt', 'lastSessionAt'])),
      page: query.page,
      pageSize: query.pageSize,
      total,
    };
  }

  /**
   * The one `where` both the page and the download use, so a filtered export is the same set the list
   * showed and not a differently-filtered one.
   *
   * A cleared search box and an unset dropdown are the same thing: no condition. Null is what the
   * statements test for, so `''` has to become null here rather than a pattern that matches everything.
   * Country lives on a branch and industry on a brand, never on the organization, so both filters are an
   * EXISTS over the rows that hang off it. An organization with three branches in Egypt matches once,
   * not three times, which a join would not promise.
   */
  private organizationWhere(query: { q?: string; countryCode?: string; industry?: string }) {
    const search = query.q?.trim() ? `%${query.q.trim()}%` : null;
    const country = query.countryCode?.trim().toUpperCase() || null;
    const industry = query.industry?.trim() || null;
    return sql`where (${search}::text is null
        or o.name ilike ${search}::text
        or exists (select 1 from brands sb where sb.organization_id = o.id and sb.name ilike ${search}::text))
      and (${country}::text is null
        or exists (select 1 from branches fbr join brands fb on fb.id = fbr.brand_id
          where fb.organization_id = o.id and fbr.country_code = ${country}::text))
      and (${industry}::text is null
        or exists (select 1 from brands ib where ib.organization_id = o.id and ib.industry = ${industry}::text))`;
  }

  async organizations(query: { page: number; pageSize: number; q?: string; countryCode?: string; industry?: string }) {
    const where = this.organizationWhere(query);
    const [{ total }] = rows<{ total: number }>(
      await this.db.execute(sql`select count(*)::int as total from organizations o ${where}`),
    );
    const items = rows(
      await this.db.execute(sql`
        select o.id, o.name, o.created_at as "createdAt", o.is_active as "isActive",
          (select count(*)::int from brands b where b.organization_id = o.id) as "brandCount",
          (select count(*)::int from branches br join brands b on b.id = br.brand_id where b.organization_id = o.id) as "branchCount"
        from organizations o
        ${where}
        -- A page boundary needs a stable order, and two organizations can share a created_at.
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

  /**
   * Every organization matching the same filters, as CSV. No page and no offset: a download that pages
   * through the list client-side would take the page size as its row count, which is how a file quietly
   * ends up with 25 rows out of 215.
   *
   * The columns are named in one place, ORGANIZATION_EXPORT_COLUMNS, and the design's list is the thing
   * that decides them; this row shape is what the list already carries so nothing here is invented.
   */
  async organizationsCsv(query: { q?: string; countryCode?: string; industry?: string }) {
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
          -- Everyone with access, each person once: the members of the organization's brands other than
          -- the owner, plus the owner. A person on two of the brands is one member, which is why this
          -- counts rows of membership filtered by user rather than rows of membership.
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
    // A BOM, because the file is opened in Excel by an Arabic-speaking person and without it the first
    // column's Arabic reads as mojibake. The line ending is CRLF for the same reader.
    return { csv: '\uFEFF' + [header, ...lines].join('\r\n') + '\r\n', count: list.length };
  }

  /** One page of brands, with the count the console shows. */
  async brands(query: { page: number; pageSize: number; organizationId?: string; industry?: string }) {
    // The filter is one condition in both statements, so the total is the count of the same set the
    // page is cut from. Null means no filter, not "brands with no organization": every brand has one.
    const org = query.organizationId ?? null;
    // Exact match on the brand's own column, and the same condition in both statements, so the total is
    // the count of the set the page is cut from. An unknown code matches nothing and the page is empty.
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
          (select coalesce(json_agg(distinct br.currency), '[]'::json) from branches br where br.brand_id = b.id) as currencies
        from brands b join organizations o on o.id = b.organization_id
        where (${org}::uuid is null or b.organization_id = ${org}::uuid)
          and (${industry}::text is null or b.industry = ${industry})
        -- A page boundary needs a stable order; two brands can share a created_at.
        order by b.created_at desc, b.id
        limit ${query.pageSize} offset ${(query.page - 1) * query.pageSize}
      `),
    );
    return { items, page: query.page, pageSize: query.pageSize, total };
  }

  /**
   * One brand, for the header of its own page in the console. The list row already carries the counts
   * and the currencies; the page needs the sector, the handle and the registration date as well, and a
   * 404 for an id that is not there rather than an empty row a screen would draw as a brand.
   */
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

  /**
   * One organization, for the header of its own page. The registration date is the row's own created_at
   * and the owner is the person the organization names; there is no account-manager column anywhere in
   * the schema, so no field here pretends to be one. The counts are over the whole set, not over a page.
   */
  async organization(id: string) {
    const [org] = rows<Record<string, unknown>>(
      await this.db.execute(sql`
        select o.id, o.name, o.created_at as "createdAt", o.is_active as "isActive",
          o.commercial_register as "commercialRegister",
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
          -- What this client has been charged, per currency. Never one number: the platform takes money
          -- in a campaign's own currency and has no exchange rate, so a single total would be a sum of
          -- different things. VOID rows are not spend, and a reversal is a negative row of its own.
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
          -- Brand growth around campaigns: the follower reading a campaign took before it started and
          -- the one it took after, averaged across the campaigns that have both. Null when no campaign
          -- has both readings, which is a state and not a zero.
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
      // Stored on the organization, null until someone fills it in: a registration number is the
      // client's, and the platform does not invent one.
      commercialRegister: (org.commercialRegister as string | null) ?? null,
      about: (org.about as string | null) ?? null,
      website: (org.website as string | null) ?? null,
      accounts: (org.accounts as { platform: string; handle: string }[] | null) ?? [],
      // The badge and its trace. `by` is a person's name, not a wire code, and both are null when
      // nobody has verified the organization.
      verified: {
        isVerified: Boolean(org.isVerified),
        at: (isoInstant(org.verifiedAt) as string | null) ?? null,
        by: (org.verifiedByName as string | null) ?? null,
      },
      // Null by construction: no ledger records an on-time payment yet, and nothing here estimates it.
      paymentCommitmentPct: (org.paymentCommitmentPct as number | null) ?? null,
      // A staff account, not a typed name. Null means nobody is assigned yet.
      accountManager:
        org.managerId === null || org.managerId === undefined
          ? null
          : { id: org.managerId, name: org.managerName, email: org.managerEmail },
      // Computed from settlement rows, per currency. Not stored, and deliberately not one total.
      totalSpend: (org.spend as { currency: string; amount: number; paid: number }[]) ?? [],
      // Computed from the brand snapshots a campaign took before and after it ran. Null until a
      // campaign has both readings.
      brandGrowth: (org.growth as { campaigns: number; beforeAvg: number; afterAvg: number; deltaAvg: number } | null) ?? null,
    };
  }

  /**
   * One branch, with the fields the list row does not carry.
   *
   * The row the console lists is a name and a city, which is not a screen. Address and coordinates are
   * already in the table, so a branch screen gets them without a schema change; there is no phone
   * column, and inventing one here would be a migration nobody asked for.
   */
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

  /** The two schedules a branch keeps: its opening hours and its bookable visit windows. */
  async branchWorkingHours(id: string) {
    await this.assertBranch(id);
    const hours = await this.db
      .select({
        id: schema.branchWorkingHours.id,
        branchId: schema.branchWorkingHours.branchId,
        kind: schema.branchWorkingHours.kind,
        dayOfWeek: schema.branchWorkingHours.dayOfWeek,
        isClosed: schema.branchWorkingHours.isClosed,
        opensAt: schema.branchWorkingHours.opensAt,
        closesAt: schema.branchWorkingHours.closesAt,
      })
      .from(schema.branchWorkingHours)
      .where(eq(schema.branchWorkingHours.branchId, id))
      .orderBy(asc(schema.branchWorkingHours.kind), asc(schema.branchWorkingHours.dayOfWeek));
    return hours;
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

  /** A branch that does not exist is a 404 on every read that hangs off it, not an empty list. */
  private async assertBranch(id: string) {
    const [row] = await this.db.select({ id: schema.branches.id }).from(schema.branches).where(eq(schema.branches.id, id));
    if (!row) throw new NotFoundException('Branch not found');
  }

  /** One page of branches, with the count the console shows. */
  async branches(query: { page: number; pageSize: number; organizationId?: string }) {
    // One condition in both statements, so the total counts the same set the page is cut from. Null is
    // no filter, not "branches of no organization": every branch hangs off a brand that has one.
    const org = query.organizationId ?? null;
    const [{ total }] = rows<{ total: number }>(
      await this.db.execute(sql`
        select count(*)::int as total
        from branches br join brands b on b.id = br.brand_id
        where (${org}::uuid is null or b.organization_id = ${org}::uuid)
      `),
    );
    const items = rows(
      await this.db.execute(sql`
        select br.id, br.name, br.country_code as "countryCode", br.city, br.phone, br.currency,
          br.is_default as "isDefault", br.is_active as "isActive",
          b.name as "brandName", o.name as "organizationName"
        from branches br join brands b on b.id = br.brand_id join organizations o on o.id = b.organization_id
        where (${org}::uuid is null or b.organization_id = ${org}::uuid)
        -- A page boundary needs a stable order, and two branches of one brand can share a name.
        order by o.name, b.name, br.name, br.id
        limit ${query.pageSize} offset ${(query.page - 1) * query.pageSize}
      `),
    );
    return { items, page: query.page, pageSize: query.pageSize, total };
  }

  async influencers(
    query: { q?: string; licenseStatus?: string; isVerified?: string; approvalStatus?: string; contentProfile?: string; platform?: string } & z.infer<typeof pageQuerySchema>,
  ) {
    const { page, pageSize } = query;
    const q = query.q?.trim() ? `%${query.q.trim()}%` : null;
    const license = LICENSE_STATUSES.includes(query.licenseStatus as never) ? query.licenseStatus : null;
    const verified = query.isVerified === 'true' ? true : query.isVerified === 'false' ? false : null;
    // The approval filter takes its values from the column's own enum, so a mistyped value narrows
    // nothing rather than silently drawing every profile under a tab named for one state.
    const approval = APPROVAL_STATUSES.includes(query.approvalStatus as never) ? query.approvalStatus : null;
    // Her content profile is a jsonb list of codes, so the filter asks whether the list contains this
    // code rather than whether it equals a string. Passed as JSON because the column is jsonb.
    const profile = query.contentProfile === undefined ? null : JSON.stringify([query.contentProfile]);
    // A platform narrows to the people who have an account there; the account carries the platform, not
    // the profile, so the condition is an EXISTS over the accounts she owns.
    const platform = query.platform ?? null;

    const where = sql`where (${q}::text is null or i.display_name ilike ${q})
          and (${license}::text is null or i.license_status = ${license}::license_status)
          and (${verified}::boolean is null or i.is_verified = ${verified})
          and (${approval}::text is null or i.approval_status = ${approval}::influencer_approval_status)
          and (${profile}::jsonb is null or i.content_profile @> ${profile}::jsonb)
          and (${platform}::text is null or exists (
            select 1 from influencer_accounts a where a.influencer_id = i.id and a.platform::text = ${platform}::text))`;

    const result = rows<Record<string, unknown>>(
      await this.db.execute(sql`
        select i.id, i.display_name as "displayName", i.country_code as "countryCode", i.city,
          i.bio, i.gender, i.birth_year as "birthYear",
          i.categories, i.content_profile as "contentProfile", i.is_verified as "isVerified",
          i.tier, i.license_status as "licenseStatus",
          i.license_number as "licenseNumber", i.rate_per_campaign_net as "ratePerCampaignNet",
          i.rate_currency as "rateCurrency", i.is_visible as "isVisible", i.created_at as "createdAt",
          i.approval_status as "approvalStatus", i.reviewed_at as "reviewedAt", i.rejection_reason as "rejectionReason",
          -- Null, not false, for a profile with no login account: there is no account state to report,
          -- and a switch drawn as off would claim she is suspended when nobody can sign in at all.
          u.is_active as "isActive",
          (select coalesce(max(a.followers), 0) from influencer_accounts a where a.influencer_id = i.id) as followers,
          -- The tier is read from the verified channels only, the same numbers a brand's card shows, so
          -- the console and the card cannot call the same person two different things.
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
    // A window count comes back with the rows. If the offset skipped all rows, count the same filter
    // separately instead of telling the console its matching profiles disappeared.
    const total = result.length || page === 1
      ? Number(result[0]?.total ?? 0)
      : rows<{ total: number }>(await this.db.execute(sql`
          select count(*)::int as total from influencers i ${where}
        `))[0].total;
    // The tier is a function of the bands and the numbers on the row, not the column an operator used
    // to type into: the console shows the same الفئة a brand sees on the card.
    const bands = await this.settings.get('tiers');
    return {
      items: result.map(({ total: _t, ...rest }) =>
        withInstants({ ...rest, tier: tierForBands(bands, { followers: rest.tierFollowers as number, engagementRate: rest.engagementRate as number | null }) }, [
          'createdAt',
          'reviewedAt',
        ]),
      ),
      total,
      page,
      pageSize,
    };
  }

  /**
   * The recent push attempts, which is the one question a deployment cannot answer about itself:
   * did this notification actually leave, and what did the provider say back. Read-only and small on
   * purpose. The attempt row already holds the answer; the console only has to be able to show it.
   */
  async pushDeliveries(query: { page: number; pageSize: number; status?: 'SENT' | 'FAILED' | 'SKIPPED' }) {
    const status = query.status ?? null;
    const result = rows<Record<string, unknown>>(
      await this.db.execute(sql`
        select d.id, d.created_at as "createdAt", d.status, d.platform,
          d.error_code as "errorCode", d.error_message as "errorMessage",
          d.provider_message_id as "providerMessageId", d.notification_id as "notificationId",
          n.title as "notificationTitle", n.category as "notificationCategory",
          u.email as "userEmail",
          right(t.token, 6) as "tokenTail",
          count(*) over () as "total"
        from push_deliveries d
        left join notifications n on n.id = d.notification_id
        left join users u on u.id = d.user_id
        left join device_tokens t on t.id = d.device_id
        where (${status}::text is null or d.status = ${status}::push_delivery_status)
        order by d.created_at desc, d.id
        limit ${query.pageSize} offset ${(query.page - 1) * query.pageSize}
      `),
    );
    const total = Number(result[0]?.total ?? 0);
    return {
      items: result.map(({ total: _t, ...rest }) => withInstants(rest, ['createdAt'])),
      total,
      page: query.page,
      pageSize: query.pageSize,
    };
  }

  /**
   * One influencer by id, for the verification review pane.
   *
   * The same row the queue carries, read directly: the pane is opened on one person and has no page to
   * take her from, and rebuilding her facts from whichever list row happened to be in memory is how a
   * review ends up describing somebody else.
   */
  async influencerById(id: string) {
    const result = rows<Record<string, unknown>>(
      await this.db.execute(sql`
        select i.id, i.display_name as "displayName", i.country_code as "countryCode", i.city,
          -- The three columns the review pane reads: her own words, how she describes herself, and the
          -- year she was born. Served by the same select as everything else about her.
          i.bio, i.gender, i.birth_year as "birthYear",
          i.categories, i.content_profile as "contentProfile", i.is_verified as "isVerified",
          i.tier, i.license_status as "licenseStatus",
          i.license_number as "licenseNumber", i.rate_per_campaign_net as "ratePerCampaignNet",
          i.rate_currency as "rateCurrency", i.is_visible as "isVisible", i.created_at as "createdAt",
          i.approval_status as "approvalStatus", i.reviewed_at as "reviewedAt", i.rejection_reason as "rejectionReason",
          -- Null, not false, for a profile with no login account: there is no account state to report.
          u.is_active as "isActive",
          (select coalesce(max(a.followers), 0) from influencer_accounts a where a.influencer_id = i.id) as followers,
          -- The tier is read from the verified channels only, the same numbers a brand's card shows, so
          -- the console and the card cannot call the same person two different things.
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
    const sets = [];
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
      // Interpolating the array directly produces a record cast - ($1, $2)::collaboration_type[] - which
      // Postgres refuses. Each value is cast on its own and the array is built explicitly.
      const values = patch.collaborationTypes.map((value) => sql`${value}::collaboration_type`);
      sets.push(sql`collaboration_types = ARRAY[${sql.join(values, sql`, `)}]::collaboration_type[]`);
    }
    if (sets.length === 0 && patch.isActive === undefined) throw new BadRequestException('Nothing to update');
    // Suspending her is a change to the account that signs in, not to the profile row: the token guard
    // already refuses a request from an inactive account, so the switch and the enforcement are one
    // write. A profile with no account has nothing to switch, and says so rather than doing nothing.
    let accountActive: boolean | undefined;
    if (patch.isActive !== undefined) {
      const [owner] = rows<{ userId: string | null }>(
        await this.db.execute(sql`select user_id as "userId" from influencers where id = ${id}::uuid`),
      );
      if (!owner) throw new NotFoundException('Influencer not found');
      if (!owner.userId) throw new BadRequestException('هذا الملف بلا حساب دخول، فلا حالة حساب لتغييرها');
      await this.db.execute(sql`update users set is_active = ${patch.isActive}, updated_at = now() where id = ${owner.userId}::uuid`);
      accountActive = patch.isActive;
    }
    // What it was, before it is overwritten: the row is only a record if it says what changed.
    const before = rows<Record<string, unknown>>(
      await this.db.execute(sql`
        select is_verified as "isVerified", is_visible as "isVisible", license_status as "licenseStatus",
          license_number as "licenseNumber", license_issuer as "licenseIssuer",
          license_expires_on as "licenseExpiresOn", license_document_key as "licenseDocumentKey", tier
        from influencers where id = ${id}::uuid
      `),
    )[0];
    // A patch that only moves the account switch touches no column of this row, so the profile update
    // is skipped rather than assembled empty: "set , updated_at" is not a statement.
    const updated = sets.length === 0
      ? rows<Record<string, unknown>>(
          await this.db.execute(sql`
            select id, display_name as "displayName", is_verified as "isVerified", is_visible as "isVisible",
              license_status as "licenseStatus", license_number as "licenseNumber",
              license_issuer as "licenseIssuer", license_expires_on as "licenseExpiresOn",
              license_document_key as "licenseDocumentKey",
              has_license as "hasLicense", license_category as "licenseCategory",
              has_rate as "hasRate", min_voucher_value as "minVoucherValue",
              collaboration_types as "collaborationTypes", tier
            from influencers where id = ${id}::uuid
          `),
        )
      : rows<Record<string, unknown>>(
          await this.db.execute(sql`
            update influencers set ${sql.join(sets, sql`, `)}, updated_at = now()
            where id = ${id}::uuid
            returning id, display_name as "displayName", is_verified as "isVerified", is_visible as "isVisible",
              license_status as "licenseStatus", license_number as "licenseNumber",
              license_issuer as "licenseIssuer", license_expires_on as "licenseExpiresOn",
              license_document_key as "licenseDocumentKey",
              has_license as "hasLicense", license_category as "licenseCategory",
              has_rate as "hasRate", min_voucher_value as "minVoucherValue",
              collaboration_types as "collaborationTypes", tier
          `),
        );
    if (updated.length === 0) throw new NotFoundException('Influencer not found');
    // Every field the console can change about a person is consequential - a badge, a tier, a licence,
    // whether brands can find her at all - so each change is written with what it moved from and to.
    await recordAudit(this.db, {
      scope: 'PLATFORM',
      actorUserId: actorUserId ?? null,
      actorKind: actorUserId ? 'USER' : 'SYSTEM',
      action: patch.isVisible !== undefined && patch.isVisible !== before?.isVisible ? (patch.isVisible ? 'INFLUENCER_SHOWN' : 'INFLUENCER_HIDDEN') : 'INFLUENCER_UPDATED',
      // The account switch is not a column of the profile row, so it rides in the record's metadata
      // rather than being silently absent from the journal.
      subjectKind: 'INFLUENCER',
      subjectId: id,
      from: before ?? null,
      to: {
        isVerified: updated[0]?.isVerified,
        isVisible: updated[0]?.isVisible,
        licenseStatus: updated[0]?.licenseStatus,
        licenseNumber: updated[0]?.licenseNumber,
        ...(patch.isActive === undefined ? {} : { isActive: patch.isActive }),
      },
      metadata: { changed: Object.keys(patch) },
    });
    // A licence change is the platform's own act, so it reaches the influencer's bell and the
    // platform's journal under التوثيق والتراخيص. Best effort: see NotificationsService.emit.
    if (patch.licenseStatus !== undefined) {
      await this.notifications.emit(this.db, await influencerLicenceRows(this.db, id, patch.licenseStatus));
    }
    // A raw sql read returns a Postgres array as its literal - {A,B} - and the console expects a list. Parsed
    // here rather than left to the screen: a caller should never have to know how the driver encodes an array.
    const row = updated[0] as Record<string, unknown> | undefined;
    const collaborationTypes = Array.isArray(row?.collaborationTypes)
      ? (row?.collaborationTypes as string[])
      : typeof row?.collaborationTypes === 'string'
        ? (row.collaborationTypes as string).replace(/^\{|\}$/g, '').split(',').filter(Boolean)
        : [];
    return { ...row, collaborationTypes, ...(accountActive === undefined ? {} : { isActive: accountActive }) };
  }

  /**
   * Approve a self-signed-up profile. Approval decides approval and nothing else: the hidden flag is
   * the console's own control, and an approval that lifted it undid a person's decision on the next
   * press. Approving an already approved profile writes the same state again rather than failing,
   * because a double click on a slow page must not be an error.
   */
  async approveInfluencer(id: string, actorUserId?: string) {
    return this.decideInfluencer(id, 'APPROVED', null, actorUserId);
  }

  /** Refuse a profile, with the reason she is shown in the app. */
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
    // Approval and rejection are the console's most consequential buttons: a refusal keeps her out of
    // discovery and an approval lets her in. The row says who decided, and from what to what.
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
    // Written where the decision committed, best effort: a profile the platform approved must not fail
    // because its notification did. See NotificationsService.emit.
    await this.notifications.emit(this.db, await influencerApprovalRows(this.db, id, status, reason));
    return updated[0];
  }

  /**
   * One page of campaigns, with the count the console shows.
   *
   * The status filter takes its values from the column's own enum, not a hand-written list: the console
   * offers a tab per status, and a status missing from the list silently widened the filter to every
   * campaign instead of narrowing it, so the tab drew the whole table under its own name.
   */
  async campaigns(query: { status?: string } & z.infer<typeof pageQuerySchema>) {
    const { page, pageSize } = query;
    const filter = campaignStatus.enumValues.includes(query.status as never) ? query.status : null;
    const [{ total }] = rows<{ total: number }>(
      await this.db.execute(sql`
        select count(*)::int as total from campaigns c
        where (${filter}::text is null or c.status = ${filter}::campaign_status)
      `),
    );
    const items = rows(
      await this.db.execute(sql`
        select c.id, c.name, c.status, c.starts_on as "startsOn", c.ends_on as "endsOn", c.currency, c.budget,
          -- Why it was sent back, so the admin who wrote the reason can read it back beside the row. A
          -- decision only one side of the conversation can see is a decision nobody can stand behind.
          c.decision_reason as "decisionReason",
          b.name as "brandName", o.name as "organizationName",
          (select count(*)::int from invitations i where i.campaign_id = c.id) as "invitationCount",
          (select count(*)::int from coverages cv join invitations i on i.id = cv.invitation_id where i.campaign_id = c.id and cv.status = 'PENDING') as "pendingCoverages"
        from campaigns c join brands b on b.id = c.brand_id join organizations o on o.id = b.organization_id
        where (${filter}::text is null or c.status = ${filter}::campaign_status)
        -- A page boundary needs a stable order, and two campaigns can share a created_at.
        order by c.created_at desc, c.id
        limit ${pageSize} offset ${(page - 1) * pageSize}
      `),
    );
    return { items, page, pageSize, total };
  }

  /**
   * One campaign, for the console's detail screen.
   *
   * A missing row is the only thing that answers 404. The screen cannot tell a campaign that does not
   * exist from a read that failed, so a failure must never be dressed as absence: a query error throws
   * and reaches the client as a 500, and only "no row" is a 404.
   *
   * Everything here is the campaign's own row plus the two counts the list already carries, so the detail
   * and the list cannot disagree about the same campaign.
   */
  async campaign(id: string) {
    const [row] = rows<Record<string, unknown>>(
      await this.db.execute(sql`
        select c.id, c.name, c.status, c.decision_reason as "decisionReason",
          c.starts_on as "startsOn", c.ends_on as "endsOn", c.currency, c.budget, c.brief,
          c.landing_url as "landingUrl", c.payment_model as "paymentModel", c.compensation,
          c.amount_per_influencer as "amountPerInfluencer", c.created_at as "createdAt",
          b.name as "brandName", o.name as "organizationName",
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
    // The same ranking the brand report returns, from the same method: a console that drew its own
    // version from the invitations list would be a second definition of the same answer.
    return { ...withInstants(row as Record<string, unknown>, ['createdAt']), types, branches, topInfluencers: await this.reports.topInfluencers(id) };
  }

  /**
   * Suspend or restore an organization.
   *
   * This is the sign-in switch and nothing else: a suspended organization's accounts are refused at
   * login and on every request, and its campaigns, brands and branches keep whatever state they were
   * in. Saying more than that on a console screen would be a promise this write does not keep.
   */
  /**
   * The organization fields an operator maintains, in one write.
   *
   * The sign-in switch keeps its own audit action because it is the one with an effect on people; the
   * registration number and the account manager are recorded as one update, with the values before and
   * after, because "who changed the account manager" is the question this log gets asked.
   */
  async updateOrganization(
    id: string,
    patch: {
      isActive?: boolean;
      commercialRegister?: string | null;
      accountManagerUserId?: string | null;
      about?: string | null;
      website?: string | null;
      accounts?: { platform: string; handle: string }[];
      verified?: boolean;
    },
    actorUserId?: string,
  ) {
    if (patch.isActive !== undefined) await this.updateOrganizationActive(id, patch.isActive, actorUserId);

    const fields: string[] = [];
    const snapshot = sql`
      select commercial_register as "commercialRegister", account_manager_user_id as "accountManagerUserId",
        about, website, is_verified as "isVerified", payment_commitment_pct as "paymentCommitmentPct",
        (select coalesce(json_agg(json_build_object('platform', a.platform, 'handle', a.handle) order by a.platform, a.handle), '[]'::json)
           from organization_accounts a where a.organization_id = o.id) as accounts
      from organizations o where o.id = ${id}::uuid
    `;
    const before = rows<Record<string, unknown>>(await this.db.execute(snapshot))[0];
    if (!before) throw new NotFoundException('Organization not found');

    // The client's own words. Empty is null, never an empty string the screen would have to guess about.
    for (const key of ['about', 'website'] as const) {
      if (patch[key] === undefined) continue;
      const value = patch[key] === null || patch[key] === '' ? null : patch[key];
      await this.db.execute(sql`update organizations set ${sql.raw(`"${key}"`)} = ${value} where id = ${id}::uuid`);
      fields.push(key);
    }

    if (patch.verified !== undefined) {
      // Who and when travel with the badge, and clearing it clears both: a badge with no author is the
      // one claim this platform will not make.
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
      // The list the console drew, written whole: a handle removed on the screen is a handle removed
      // here, and a duplicate of the same handle on the same platform is the same account said twice.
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
    if (patch.accountManagerUserId !== undefined) {
      // A manager has to be a real staff account: a dangling reference would draw an empty name on the
      // screen and blame nobody. Null clears the assignment.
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

  /**
   * A brand under an organization, with the default branch its currency comes from.
   *
   * The console owns this rather than the brand's own screens: a brand carries money, because its
   * branches' country decides the currency every campaign under it is priced and paid in. So creating
   * one is a platform act, and it is audited as one.
   *
   * The organization's owner is added as the brand's owner in the same transaction. A brand nobody can
   * sign in to is a brand that exists only in the database, and the client that asked for it would be
   * told it was created and then find nothing to work in.
   */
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
    // The same rule the signup path uses: only a country where campaigns can be launched has a currency
    // a branch can be priced in.
    if (!country || !country.campaignsEnabled) throw new ForbiddenException('Campaigns are not enabled in this country');
    return this.db.transaction(async (tx) => {
      const [brand] = await tx
        .insert(schema.brands)
        .values({ organizationId, name: input.name })
        .returning();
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

  async updateOrganizationActive(id: string, isActive: boolean, actorUserId?: string) {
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

  /**
   * Suspend or restore a platform admin account.
   *
   * Two refusals, both in words the console shows: nobody suspends themselves mid-session, and the last
   * active admin cannot be suspended, because the switch that would undo it would be behind the lock.
   */
  async updateStaffActive(id: string, isActive: boolean, actorUserId: string) {
    const [target] = rows<{ id: string; role: string; isActive: boolean }>(
      await this.db.execute(sql`select id, role, is_active as "isActive" from users where id = ${id}::uuid`),
    );
    if (!target || target.role !== 'PLATFORM_ADMIN') throw new NotFoundException('Staff account not found');
    if (!isActive) {
      if (target.id === actorUserId) {
        throw new BadRequestException('لا يمكنك إيقاف حسابك أنت. اطلب من مدير آخر أن يوقفه.');
      }
      const [{ count }] = rows<{ count: number }>(
        await this.db.execute(sql`select count(*)::int as count from users where role = 'PLATFORM_ADMIN' and is_active`),
      );
      if (count <= 1) {
        throw new BadRequestException('لا يمكن إيقاف آخر حساب إدارة نشط. أضف مديراً آخر أولاً.');
      }
    }
    if (target.isActive === isActive) return { id, isActive };
    await this.db.execute(sql`update users set is_active = ${isActive}, updated_at = now() where id = ${id}::uuid`);
    await recordAudit(this.db, {
      scope: 'PLATFORM',
      actorUserId,
      actorKind: 'USER',
      action: isActive ? 'STAFF_RESTORED' : 'STAFF_SUSPENDED',
      subjectKind: 'USER',
      subjectId: id,
      from: { isActive: target.isActive },
      to: { isActive },
    });
    return { id, isActive };
  }

  /**
   * One campaign's invitations, with the moment each agreement happened.
   *
   * accepted_at is a record, not a calculation: it is written when the invitation is accepted and it is
   * null on every invitation completed before the column existed, because a date worked out from
   * updated_at would be a guess wearing the clothes of a fact. The console shows the null as "غير
   * معروف" rather than inventing one.
   */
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
          i.created_at as "createdAt",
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

  /**
   * One page of the moderation queue, with the count the console shows.
   *
   * An unknown or absent status falls back to PENDING, which is what the queue is for; the values
   * themselves come from the column's own enum so a status cannot be added and missed here.
   */
  async coverages(query: { status?: string; platform?: string; influencerId?: string } & z.infer<typeof pageQuerySchema>) {
    const { page, pageSize } = query;
    const filter = coverageStatus.enumValues.includes(query.status as never) ? query.status : 'PENDING';
    const platformFilter = PLATFORMS.includes(query.platform as never) ? query.platform : null;
    // A person's own coverages, whatever their status: the detail screen asks "what has she sent us",
    // which is not the moderation queue's question and must not be answered by its default.
    const influencer = query.influencerId ?? null;
    const [{ total }] = rows<{ total: number }>(
      await this.db.execute(sql`
        select count(*)::int as total from coverages cv
        join invitations ci on ci.id = cv.invitation_id
        where (${influencer}::uuid is null or ci.influencer_id = ${influencer}::uuid)
          and (${influencer}::uuid is not null or cv.status = ${filter}::coverage_status)
          and (${platformFilter}::text is null or cv.platform = ${platformFilter}::platform_key)
      `),
    );
    const items = rows(
      await this.db.execute(sql`
        select cv.id, cv.platform, cv.format, cv.url, cv.status, cv.feedback, cv.created_at as "createdAt",
          cv.reviewed_at as "reviewedAt",
          -- What the platform read off the post, or null with the row's own note saying why it could not.
          cv.views, cv.likes, cv.comments, cv.metrics_read_at as "metricsReadAt", cv.metrics_note as "metricsNote",
          -- A row a later submission replaced. The reviewer sees it in place with its own date, and
          -- the queue must not offer to decide it: the replacement is the row that decides.
          exists (select 1 from coverages c2 where c2.supersedes_id = cv.id) as "superseded",
          inf.display_name as "influencerName", c.name as "campaignName", b.name as "brandName",
          br.name as "branchName"
        from coverages cv
        join invitations i on i.id = cv.invitation_id
        join influencers inf on inf.id = i.influencer_id
        join campaigns c on c.id = i.campaign_id
        join brands b on b.id = c.brand_id
        left join branches br on br.id = i.branch_id
        where (${influencer}::uuid is null or i.influencer_id = ${influencer}::uuid)
          -- The moderation default applies to the queue. Asked for one person, the answer is every row
          -- she has, whatever state it is in, because the screen is telling her story and not triaging.
          and (${influencer}::uuid is not null or cv.status = ${filter}::coverage_status)
          and (${platformFilter}::text is null or cv.platform = ${platformFilter}::platform_key)
        -- A moderation queue reads oldest first, and a page boundary needs a stable order.
        order by cv.created_at asc, cv.id
        limit ${pageSize} offset ${(page - 1) * pageSize}
      `),
    );
    return {
      items: items.map((row) =>
        withInstants(row as Record<string, unknown>, ['createdAt', 'reviewedAt', 'metricsReadAt']),
      ),
      page,
      pageSize,
      total,
    };
  }

  /**
   * The platform moderating a coverage. It is the same decision the brand makes, through the same
   * method, so the superseded guard and the chain that completes the invitation happen on either path;
   * `reviewedBy` records that the platform, not the brand, was the decider.
   */
  async reviewCoverage(id: string, body: z.infer<typeof coverageReviewSchema>, reviewerId: string) {
    return this.coverageReview.reviewAsPlatform(id, { status: body.status, feedback: body.feedback ?? undefined }, reviewerId);
  }
}
