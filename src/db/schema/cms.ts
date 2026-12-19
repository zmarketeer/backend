import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { users } from './core.js';
import { cmsBadgeVariant, cmsMenuKey } from './enums.js';

const id = () => uuid('id').primaryKey().default(sql`gen_random_uuid()`);
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();

export type CmsPageDocument = {
  metaTitle: string;
  metaDescription: string;
  content: unknown;
};

/**
 * One row per (pageKey, locale). Admin edits `draft`; the public website reads `published` only,
 * so work-in-progress copy and metadata never leak before an explicit publish.
 */
export const cmsPages = pgTable('cms_pages', {
  id: id(),
  pageKey: text('page_key').notNull(),
  locale: text('locale').notNull(),
  draft: jsonb('draft').$type<CmsPageDocument>().notNull(),
  published: jsonb('published').$type<CmsPageDocument>(),
  draftUpdatedAt: timestamp('draft_updated_at', { withTimezone: true }).notNull().defaultNow(),
  draftUpdatedBy: uuid('draft_updated_by').references(() => users.id, { onDelete: 'set null' }),
  publishedAt: timestamp('published_at', { withTimezone: true }),
  publishedBy: uuid('published_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  uniqueIndex('cms_pages_page_locale_uq').on(t.pageKey, t.locale),
]);

/**
 * Header and footer navigation items. Every row targets either a known website RouteKey or an
 * explicit href (never both, never neither), enforced at the database layer.
 */
export const cmsMenuItems = pgTable('cms_menu_items', {
  id: id(),
  menu: cmsMenuKey('menu').notNull(),
  labelAr: text('label_ar').notNull(),
  labelEn: text('label_en').notNull(),
  routeKey: text('route_key'),
  href: text('href'),
  sortOrder: integer('sort_order').notNull(),
  enabled: boolean('enabled').notNull().default(true),
}, (t) => [
  index('cms_menu_items_menu_order_idx').on(t.menu, t.sortOrder),
  check('cms_menu_items_target_ck', sql`(${t.routeKey} IS NULL) <> (${t.href} IS NULL)`),
]);

/**
 * Single source of truth for the contact channels displayed on the website contact page.
 * Managed at /content/contact and intentionally excluded from cms_pages contact JSON.
 */
export const cmsContactChannels = pgTable('cms_contact_channels', {
  id: id(),
  labelAr: text('label_ar').notNull(),
  labelEn: text('label_en').notNull(),
  valueAr: text('value_ar').notNull(),
  valueEn: text('value_en').notNull(),
  href: text('href'),
  badgeAr: text('badge_ar').notNull(),
  badgeEn: text('badge_en').notNull(),
  badgeVariant: cmsBadgeVariant('badge_variant').notNull(),
  sortOrder: integer('sort_order').notNull(),
  enabled: boolean('enabled').notNull().default(true),
}, (t) => [
  index('cms_contact_channels_order_idx').on(t.sortOrder),
]);

/** Singleton site chrome settings (footer tagline, contact email/address, copyright). */
export const cmsSiteSettings = pgTable('cms_site_settings', {
  id: smallint('id').primaryKey().default(1),
  taglineAr: text('tagline_ar').notNull(),
  taglineEn: text('tagline_en').notNull(),
  contactEmail: text('contact_email').notNull(),
  addressAr: text('address_ar').notNull(),
  addressEn: text('address_en').notNull(),
  copyrightAr: text('copyright_ar').notNull(),
  copyrightEn: text('copyright_en').notNull(),
  updatedAt: updatedAt(),
  updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
}, (t) => [
  check('cms_site_settings_singleton_ck', sql`${t.id} = 1`),
]);
