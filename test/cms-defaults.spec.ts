import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import * as schema from '../src/db/schema/index.js';
import {
  DEFAULT_CMS_CONTACT_CHANNELS,
  DEFAULT_CMS_NAVIGATION,
  DEFAULT_CMS_PAGES,
  DEFAULT_CMS_SITE_SETTINGS,
} from '../src/modules/cms/cms-defaults.js';
import { seedCmsDefaults } from '../src/modules/cms/cms-seed.js';
import {
  CMS_LOCALES,
  PAGE_KEYS,
  contactChannelsUpdateSchema,
  navigationSchema,
  pageDraftSchemaFor,
  siteSettingsSchema,
} from '../src/modules/cms/cms.schemas.js';
import { createTestDb } from './db-fixtures.js';

describe('CMS defaults and idempotent seeding', () => {
  it('validates every default page against its page schema in both locales', () => {
    for (const pageKey of PAGE_KEYS) {
      const schemaForPage = pageDraftSchemaFor(pageKey);
      for (const locale of CMS_LOCALES) {
        const parsed = schemaForPage.safeParse(DEFAULT_CMS_PAGES[pageKey][locale]);
        expect(parsed.success, `${pageKey}/${locale}: ${parsed.success ? '' : JSON.stringify(parsed.error.issues)}`).toBe(true);
      }
    }
    // Contact page defaults must not duplicate channels (channels live in cms_contact_channels).
    expect('channels' in (DEFAULT_CMS_PAGES.contact.ar.content as Record<string, unknown>)).toBe(false);
    expect('channels' in (DEFAULT_CMS_PAGES.contact.en.content as Record<string, unknown>)).toBe(false);
  });

  it('validates default navigation, contact channels, and site settings against their schemas', () => {
    expect(navigationSchema.safeParse(DEFAULT_CMS_NAVIGATION).success).toBe(true);
    expect(contactChannelsUpdateSchema.safeParse({ channels: DEFAULT_CMS_CONTACT_CHANNELS }).success).toBe(true);
    expect(siteSettingsSchema.safeParse(DEFAULT_CMS_SITE_SETTINGS).success).toBe(true);
  });

  it('seeds 12 published pages and chrome on a fresh database and is idempotent on rerun', async () => {
    const ctx = await createTestDb();
    try {
      const first = await seedCmsDefaults(ctx.db);
      expect(first.pagesInserted).toBe(12);
      expect(first.menuItemsInserted).toBeGreaterThan(0);
      expect(first.contactChannelsInserted).toBe(DEFAULT_CMS_CONTACT_CHANNELS.length);
      expect(first.siteSettingsInserted).toBe(1);

      const pages = await ctx.db.select().from(schema.cmsPages);
      expect(pages).toHaveLength(12);
      expect(pages.every((row) => row.published !== null && row.publishedAt !== null)).toBe(true);

      // Mutate one seeded row and re-seed: existing rows must remain untouched.
      await ctx.db
        .update(schema.cmsSiteSettings)
        .set({ contactEmail: 'custom@zmarketeer.com' })
        .where(eq(schema.cmsSiteSettings.id, 1));

      const second = await seedCmsDefaults(ctx.db);
      expect(second).toEqual({
        pagesInserted: 0,
        menuItemsInserted: 0,
        contactChannelsInserted: 0,
        siteSettingsInserted: 0,
      });

      const [settings] = await ctx.db.select().from(schema.cmsSiteSettings);
      expect(settings.contactEmail).toBe('custom@zmarketeer.com');
    } finally {
      await ctx.close();
    }
  }, 120_000);
});
