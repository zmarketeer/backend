import type { Db } from '../../db/db.js';
import { schema } from '../../db/db.js';
import {
  DEFAULT_CMS_CONTACT_CHANNELS,
  DEFAULT_CMS_NAVIGATION,
  DEFAULT_CMS_PAGES,
  DEFAULT_CMS_SITE_SETTINGS,
} from './cms-defaults.js';
import { CMS_LOCALES, PAGE_KEYS, type CmsNavigationInput } from './cms.schemas.js';

export type CmsSeedResult = {
  pagesInserted: number;
  menuItemsInserted: number;
  contactChannelsInserted: number;
  siteSettingsInserted: number;
};

function flattenNavigationRows(navigation: CmsNavigationInput) {
  const groups = [
    { menu: 'HEADER' as const, items: navigation.header },
    { menu: 'FOOTER_PLATFORM' as const, items: navigation.footerPlatform },
    { menu: 'FOOTER_LEGAL' as const, items: navigation.footerLegal },
  ];
  return groups.flatMap(({ menu, items }) =>
    items.map((item, index) => ({
      menu,
      labelAr: item.labelAr,
      labelEn: item.labelEn,
      routeKey: item.routeKey,
      href: item.href,
      sortOrder: index,
      enabled: item.enabled,
    })),
  );
}

/**
 * Idempotently seeds baseline published CMS pages and site chrome.
 * Existing rows are never overwritten so re-running on a live database is safe.
 */
export async function seedCmsDefaults(db: Db): Promise<CmsSeedResult> {
  const now = new Date();
  let pagesInserted = 0;

  for (const pageKey of PAGE_KEYS) {
    for (const locale of CMS_LOCALES) {
      const doc = DEFAULT_CMS_PAGES[pageKey][locale];
      const inserted = await db
        .insert(schema.cmsPages)
        .values({
          pageKey,
          locale,
          draft: doc,
          published: doc,
          draftUpdatedAt: now,
          publishedAt: now,
        })
        .onConflictDoNothing({ target: [schema.cmsPages.pageKey, schema.cmsPages.locale] })
        .returning({ id: schema.cmsPages.id });
      pagesInserted += inserted.length;
    }
  }

  let menuItemsInserted = 0;
  const [existingMenu] = await db.select({ id: schema.cmsMenuItems.id }).from(schema.cmsMenuItems).limit(1);
  if (!existingMenu) {
    const rows = flattenNavigationRows(DEFAULT_CMS_NAVIGATION);
    if (rows.length > 0) {
      const inserted = await db.insert(schema.cmsMenuItems).values(rows).returning({ id: schema.cmsMenuItems.id });
      menuItemsInserted = inserted.length;
    }
  }

  let contactChannelsInserted = 0;
  const [existingChannel] = await db
    .select({ id: schema.cmsContactChannels.id })
    .from(schema.cmsContactChannels)
    .limit(1);
  if (!existingChannel && DEFAULT_CMS_CONTACT_CHANNELS.length > 0) {
    const inserted = await db
      .insert(schema.cmsContactChannels)
      .values(
        DEFAULT_CMS_CONTACT_CHANNELS.map((channel, index) => ({
          ...channel,
          sortOrder: index,
        })),
      )
      .returning({ id: schema.cmsContactChannels.id });
    contactChannelsInserted = inserted.length;
  }

  const insertedSettings = await db
    .insert(schema.cmsSiteSettings)
    .values({ id: 1, ...DEFAULT_CMS_SITE_SETTINGS, updatedAt: now })
    .onConflictDoNothing()
    .returning({ id: schema.cmsSiteSettings.id });

  return {
    pagesInserted,
    menuItemsInserted,
    contactChannelsInserted,
    siteSettingsInserted: insertedSettings.length,
  };
}
