import { isDeepStrictEqual } from 'node:util';
import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, eq } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';
import { publishedDocumentVersion } from '../../common/published-terms.js';
import type { CmsPageDocument } from '../../db/schema/cms.js';
import { recordAudit } from '../platform/audit.service.js';
import { DEFAULT_CMS_SITE_SETTINGS } from './cms-defaults.js';
import {
  CMS_LOCALES,
  PAGE_KEYS,
  pageDraftSchemaFor,
  type CmsContactChannelInput,
  type CmsLocale,
  type CmsMenuItemInput,
  type CmsNavigationInput,
  type CmsSiteSettingsInput,
  type PageKey,
} from './cms.schemas.js';

// Deterministic subject UUIDs for singleton/collection CMS audit events (audit_events.subject_id is uuid).
const CMS_NAVIGATION_SUBJECT_ID = '00000000-0000-4000-8000-00000000c001';
const CMS_CONTACT_SUBJECT_ID = '00000000-0000-4000-8000-00000000c002';
const CMS_SITE_SUBJECT_ID = '00000000-0000-4000-8000-00000000c003';

type PageRow = typeof schema.cmsPages.$inferSelect;

/**
 * Compares draft vs published using structural deep equality rather than JSON.stringify,
 * because PostgreSQL JSONB reorders object keys internally and would otherwise cause
 * false-positive "unpublished changes" after a publish.
 */
export function hasUnpublishedChanges(
  draft: CmsPageDocument,
  published: CmsPageDocument | null,
): boolean {
  if (published === null) return true;
  return !isDeepStrictEqual(draft, published);
}

function validatePageDraft(pageKey: PageKey, rawBody: unknown): CmsPageDocument {
  const parsed = pageDraftSchemaFor(pageKey).safeParse(rawBody);
  if (!parsed.success) {
    throw new BadRequestException({
      code: 'CMS_INVALID_PAGE_PAYLOAD',
      message: 'Validation failed for CMS page payload',
      issues: parsed.error.issues,
    });
  }
  return parsed.data;
}

function toPageSummary(row: PageRow) {
  return {
    pageKey: row.pageKey as PageKey,
    locale: row.locale as CmsLocale,
    seeded: true,
    hasUnpublishedChanges: hasUnpublishedChanges(row.draft, row.published),
    draftUpdatedAt: row.draftUpdatedAt.toISOString(),
    publishedAt: row.publishedAt ? row.publishedAt.toISOString() : null,
  };
}

function toPageDetail(row: PageRow) {
  return {
    pageKey: row.pageKey as PageKey,
    locale: row.locale as CmsLocale,
    draft: row.draft,
    published: row.published,
    hasUnpublishedChanges: hasUnpublishedChanges(row.draft, row.published),
    draftUpdatedAt: row.draftUpdatedAt.toISOString(),
    publishedAt: row.publishedAt ? row.publishedAt.toISOString() : null,
  };
}

function groupNavigationRows(rows: (typeof schema.cmsMenuItems.$inferSelect)[]): CmsNavigationInput {
  const grouped: CmsNavigationInput = { header: [], footerPlatform: [], footerLegal: [] };
  for (const row of rows) {
    const item: CmsMenuItemInput = {
      labelAr: row.labelAr,
      labelEn: row.labelEn,
      routeKey: row.routeKey as PageKey | null,
      href: row.href,
      sortOrder: row.sortOrder,
      enabled: row.enabled,
    };
    if (row.menu === 'HEADER') grouped.header.push(item);
    else if (row.menu === 'FOOTER_PLATFORM') grouped.footerPlatform.push(item);
    else grouped.footerLegal.push(item);
  }
  return grouped;
}

function mapChannelRow(row: typeof schema.cmsContactChannels.$inferSelect): CmsContactChannelInput {
  return {
    labelAr: row.labelAr,
    labelEn: row.labelEn,
    valueAr: row.valueAr,
    valueEn: row.valueEn,
    href: row.href,
    badgeAr: row.badgeAr,
    badgeEn: row.badgeEn,
    badgeVariant: row.badgeVariant,
    sortOrder: row.sortOrder,
    enabled: row.enabled,
  };
}

function mapSettingsRow(row: typeof schema.cmsSiteSettings.$inferSelect): CmsSiteSettingsInput {
  return {
    taglineAr: row.taglineAr,
    taglineEn: row.taglineEn,
    contactEmail: row.contactEmail,
    addressAr: row.addressAr,
    addressEn: row.addressEn,
    copyrightAr: row.copyrightAr,
    copyrightEn: row.copyrightEn,
  };
}

@Injectable()
export class CmsService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async listPages() {
    const rows = await this.db.select().from(schema.cmsPages);
    const byKey = new Map(rows.map((row) => [`${row.pageKey}:${row.locale}`, row]));
    const summaries = [];
    for (const pageKey of PAGE_KEYS) {
      for (const locale of CMS_LOCALES) {
        const row = byKey.get(`${pageKey}:${locale}`);
        summaries.push(
          row
            ? toPageSummary(row)
            : {
                pageKey,
                locale,
                seeded: false,
                hasUnpublishedChanges: false,
                draftUpdatedAt: null,
                publishedAt: null,
              },
        );
      }
    }
    return summaries;
  }

  private async findPageOrThrow(exec: Db, pageKey: PageKey, locale: CmsLocale): Promise<PageRow> {
    const [row] = await exec
      .select()
      .from(schema.cmsPages)
      .where(and(eq(schema.cmsPages.pageKey, pageKey), eq(schema.cmsPages.locale, locale)));
    if (!row) {
      throw new NotFoundException({ code: 'CMS_PAGE_NOT_FOUND', message: `CMS page ${pageKey}/${locale} not found` });
    }
    return row;
  }

  async getPage(pageKey: PageKey, locale: CmsLocale) {
    const row = await this.findPageOrThrow(this.db, pageKey, locale);
    return toPageDetail(row);
  }

  async saveDraft(pageKey: PageKey, locale: CmsLocale, rawBody: unknown, actorUserId: string) {
    const validatedDraft = validatePageDraft(pageKey, rawBody);
    const now = new Date();
    const [saved] = await this.db
      .insert(schema.cmsPages)
      .values({
        pageKey,
        locale,
        draft: validatedDraft,
        published: null,
        draftUpdatedAt: now,
        draftUpdatedBy: actorUserId,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [schema.cmsPages.pageKey, schema.cmsPages.locale],
        set: {
          draft: validatedDraft,
          draftUpdatedAt: now,
          draftUpdatedBy: actorUserId,
          updatedAt: now,
        },
      })
      .returning();
    return toPageSummary(saved);
  }

  async publish(pageKey: PageKey, locale: CmsLocale, actorUserId: string) {
    return this.db.transaction(async (tx) => {
      const row = await this.findPageOrThrow(tx as unknown as Db, pageKey, locale);
      const validatedDraft = validatePageDraft(pageKey, row.draft);
      if (!hasUnpublishedChanges(validatedDraft, row.published)) {
        return toPageSummary(row);
      }
      const now = new Date();
      const [updated] = await tx
        .update(schema.cmsPages)
        .set({
          published: validatedDraft,
          publishedAt: now,
          publishedBy: actorUserId,
          updatedAt: now,
        })
        .where(eq(schema.cmsPages.id, row.id))
        .returning();
      await recordAudit(tx as unknown as Db, {
        scope: 'PLATFORM',
        actorUserId,
        action: 'cms.page.published',
        subjectKind: 'cms_page',
        subjectId: row.id,
        from: row.published ? { metaTitle: row.published.metaTitle } : null,
        to: { metaTitle: validatedDraft.metaTitle },
        metadata: { pageKey, locale },
      });
      return toPageSummary(updated);
    });
  }

  async discardDraft(pageKey: PageKey, locale: CmsLocale, actorUserId: string) {
    return this.db.transaction(async (tx) => {
      const row = await this.findPageOrThrow(tx as unknown as Db, pageKey, locale);
      if (row.published === null) {
        throw new BadRequestException({
          code: 'CMS_NO_PUBLISHED_VERSION',
          message: 'Cannot discard draft when no published version exists',
        });
      }
      const now = new Date();
      const [updated] = await tx
        .update(schema.cmsPages)
        .set({
          draft: row.published,
          draftUpdatedAt: now,
          draftUpdatedBy: actorUserId,
          updatedAt: now,
        })
        .where(eq(schema.cmsPages.id, row.id))
        .returning();
      await recordAudit(tx as unknown as Db, {
        scope: 'PLATFORM',
        actorUserId,
        action: 'cms.page.draft_discarded',
        subjectKind: 'cms_page',
        subjectId: row.id,
        metadata: { pageKey, locale },
      });
      return toPageSummary(updated);
    });
  }

  async getNavigation(): Promise<CmsNavigationInput> {
    const rows = await this.db
      .select()
      .from(schema.cmsMenuItems)
      .orderBy(asc(schema.cmsMenuItems.menu), asc(schema.cmsMenuItems.sortOrder));
    return groupNavigationRows(rows);
  }

  async replaceNavigation(input: CmsNavigationInput, actorUserId: string): Promise<CmsNavigationInput> {
    const flatRows = [
      ...input.header.map((item, sortOrder) => ({ ...item, menu: 'HEADER' as const, sortOrder })),
      ...input.footerPlatform.map((item, sortOrder) => ({ ...item, menu: 'FOOTER_PLATFORM' as const, sortOrder })),
      ...input.footerLegal.map((item, sortOrder) => ({ ...item, menu: 'FOOTER_LEGAL' as const, sortOrder })),
    ];
    return this.db.transaction(async (tx) => {
      const previous = await tx.select({ id: schema.cmsMenuItems.id }).from(schema.cmsMenuItems);
      await tx.delete(schema.cmsMenuItems);
      if (flatRows.length > 0) {
        await tx.insert(schema.cmsMenuItems).values(flatRows);
      }
      await recordAudit(tx as unknown as Db, {
        scope: 'PLATFORM',
        actorUserId,
        action: 'cms.navigation.updated',
        subjectKind: 'cms_navigation',
        subjectId: CMS_NAVIGATION_SUBJECT_ID,
        from: { count: previous.length },
        to: {
          headerCount: input.header.length,
          footerPlatformCount: input.footerPlatform.length,
          footerLegalCount: input.footerLegal.length,
        },
      });
      const stored = await tx
        .select()
        .from(schema.cmsMenuItems)
        .orderBy(asc(schema.cmsMenuItems.menu), asc(schema.cmsMenuItems.sortOrder));
      return groupNavigationRows(stored);
    });
  }

  async getContactChannels(): Promise<CmsContactChannelInput[]> {
    const rows = await this.db
      .select()
      .from(schema.cmsContactChannels)
      .orderBy(asc(schema.cmsContactChannels.sortOrder));
    return rows.map(mapChannelRow);
  }

  async getAdminContact() {
    const [channels, site] = await Promise.all([this.getContactChannels(), this.getSiteSettings()]);
    return { channels, site };
  }

  async replaceContactChannels(channels: CmsContactChannelInput[], actorUserId: string): Promise<CmsContactChannelInput[]> {
    const normalized = channels.map((channel, sortOrder) => ({ ...channel, sortOrder }));
    return this.db.transaction(async (tx) => {
      const previous = await tx.select({ id: schema.cmsContactChannels.id }).from(schema.cmsContactChannels);
      await tx.delete(schema.cmsContactChannels);
      if (normalized.length > 0) {
        await tx.insert(schema.cmsContactChannels).values(normalized);
      }
      await recordAudit(tx as unknown as Db, {
        scope: 'PLATFORM',
        actorUserId,
        action: 'cms.contact.updated',
        subjectKind: 'cms_contact',
        subjectId: CMS_CONTACT_SUBJECT_ID,
        from: { count: previous.length },
        to: { count: normalized.length },
      });
      const stored = await tx
        .select()
        .from(schema.cmsContactChannels)
        .orderBy(asc(schema.cmsContactChannels.sortOrder));
      return stored.map(mapChannelRow);
    });
  }

  async getSiteSettings(): Promise<CmsSiteSettingsInput> {
    const [row] = await this.db
      .select()
      .from(schema.cmsSiteSettings)
      .where(eq(schema.cmsSiteSettings.id, 1));
    return row ? mapSettingsRow(row) : DEFAULT_CMS_SITE_SETTINGS;
  }

  async updateSiteSettings(input: CmsSiteSettingsInput, actorUserId: string): Promise<CmsSiteSettingsInput> {
    const now = new Date();
    return this.db.transaction(async (tx) => {
      const [previous] = await tx
        .select()
        .from(schema.cmsSiteSettings)
        .where(eq(schema.cmsSiteSettings.id, 1));
      const [saved] = await tx
        .insert(schema.cmsSiteSettings)
        .values({ id: 1, ...input, updatedAt: now, updatedBy: actorUserId })
        .onConflictDoUpdate({
          target: schema.cmsSiteSettings.id,
          set: { ...input, updatedAt: now, updatedBy: actorUserId },
        })
        .returning();
      await recordAudit(tx as unknown as Db, {
        scope: 'PLATFORM',
        actorUserId,
        action: 'cms.site.updated',
        subjectKind: 'cms_site',
        subjectId: CMS_SITE_SUBJECT_ID,
        from: previous ? mapSettingsRow(previous) : null,
        to: mapSettingsRow(saved),
      });
      return mapSettingsRow(saved);
    });
  }

  async getPublishedPage(pageKey: PageKey, locale: CmsLocale) {
    const [row] = await this.db
      .select({
        published: schema.cmsPages.published,
        publishedAt: schema.cmsPages.publishedAt,
      })
      .from(schema.cmsPages)
      .where(and(eq(schema.cmsPages.pageKey, pageKey), eq(schema.cmsPages.locale, locale)));
    if (!row || row.published === null || row.publishedAt === null) {
      throw new NotFoundException({
        code: 'CMS_PAGE_NOT_PUBLISHED',
        message: `CMS page ${pageKey}/${locale} has no published content`,
      });
    }
    return {
      pageKey,
      locale,
      metaTitle: row.published.metaTitle,
      metaDescription: row.published.metaDescription,
      content: row.published.content,
      // Computed by the one function that knows where a version lives, so the terms acceptance route and this
      // payload cannot disagree about which text is current.
      version: publishedDocumentVersion(row.published),
      publishedAt: row.publishedAt.toISOString(),
    };
  }

  async getPublicSite(locale: CmsLocale) {
    const [siteRow, menuRows, channelRows] = await Promise.all([
      this.getSiteSettings(),
      this.db
        .select()
        .from(schema.cmsMenuItems)
        .where(eq(schema.cmsMenuItems.enabled, true))
        .orderBy(asc(schema.cmsMenuItems.menu), asc(schema.cmsMenuItems.sortOrder)),
      this.db
        .select()
        .from(schema.cmsContactChannels)
        .where(eq(schema.cmsContactChannels.enabled, true))
        .orderBy(asc(schema.cmsContactChannels.sortOrder)),
    ]);

    const isAr = locale === 'ar';
    const projectMenu = (menu: 'HEADER' | 'FOOTER_PLATFORM' | 'FOOTER_LEGAL') =>
      menuRows
        .filter((row) => row.menu === menu)
        .map((row) => ({
          label: isAr ? row.labelAr : row.labelEn,
          routeKey: row.routeKey as PageKey | null,
          href: row.href,
          sortOrder: row.sortOrder,
        }));

    return {
      locale,
      site: {
        tagline: isAr ? siteRow.taglineAr : siteRow.taglineEn,
        contactEmail: siteRow.contactEmail,
        address: isAr ? siteRow.addressAr : siteRow.addressEn,
        copyright: isAr ? siteRow.copyrightAr : siteRow.copyrightEn,
      },
      navigation: {
        header: projectMenu('HEADER'),
        footerPlatform: projectMenu('FOOTER_PLATFORM'),
        footerLegal: projectMenu('FOOTER_LEGAL'),
      },
      contactChannels: channelRows.map((row) => ({
        label: isAr ? row.labelAr : row.labelEn,
        value: isAr ? row.valueAr : row.valueEn,
        href: row.href,
        badge: isAr ? row.badgeAr : row.badgeEn,
        badgeVariant: row.badgeVariant.toLowerCase() as 'primary' | 'tinted' | 'mono',
        sortOrder: row.sortOrder,
      })),
    };
  }
}
