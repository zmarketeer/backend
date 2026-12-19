import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../src/db/schema/index.js';
import { DEFAULT_CMS_SITE_SETTINGS } from '../src/modules/cms/cms-defaults.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

describe('CMS navigation, contact channels, and site settings', () => {
  let ctx: TestCtx;
  let auth: { Authorization: string };

  beforeAll(async () => {
    ctx = await createTestApp();
    const { adminToken } = await seededContext(ctx, 2);
    auth = { Authorization: `Bearer ${adminToken}` };
  }, 120_000);

  afterAll(async () => {
    await ctx?.close();
  });

  it('replaces navigation, contact channels, and site settings with audit rows and projects enabled locale data publicly', async () => {
    const putNav = await request(ctx.http())
      .put('/v1/admin/cms/navigation')
      .set(auth)
      .send({
        header: [
          { labelAr: 'المميزات', labelEn: 'Features', routeKey: null, href: '#features', sortOrder: 0, enabled: true },
          { labelAr: 'مخفي', labelEn: 'Hidden', routeKey: 'terms', href: null, sortOrder: 1, enabled: false },
        ],
        footerPlatform: [
          { labelAr: 'للمؤثرين', labelEn: 'For Creators', routeKey: 'influencers', href: null, sortOrder: 0, enabled: true },
        ],
        footerLegal: [
          { labelAr: 'حذف البيانات', labelEn: 'Data Deletion', routeKey: null, href: '/privacy-policy#sec-6', sortOrder: 0, enabled: true },
        ],
      });
    expect(putNav.status).toBe(200);
    expect(putNav.body.header).toHaveLength(2);

    const putContact = await request(ctx.http())
      .put('/v1/admin/cms/contact')
      .set(auth)
      .send({
        channels: [
          {
            labelAr: 'المبيعات',
            labelEn: 'Sales',
            valueAr: 'sales@zmarketeer.com',
            valueEn: 'sales@zmarketeer.com',
            href: 'mailto:sales@zmarketeer.com',
            badgeAr: 'سريع',
            badgeEn: 'Fast',
            badgeVariant: 'PRIMARY',
            sortOrder: 0,
            enabled: true,
          },
          {
            labelAr: 'هاتف',
            labelEn: 'Phone',
            valueAr: '+966500000000',
            valueEn: '+966500000000',
            href: 'tel:+966500000000',
            badgeAr: 'مباشر',
            badgeEn: 'Direct',
            badgeVariant: 'TINTED',
            sortOrder: 1,
            enabled: false,
          },
        ],
      });
    expect(putContact.status).toBe(200);
    expect(putContact.body.channels).toHaveLength(2);

    const putSite = await request(ctx.http())
      .put('/v1/admin/cms/site')
      .set(auth)
      .send({
        taglineAr: 'شعار عربي',
        taglineEn: 'English tagline',
        contactEmail: 'team@zmarketeer.com',
        addressAr: 'الرياض',
        addressEn: 'Riyadh',
        copyrightAr: '© 2026 عربي',
        copyrightEn: '© 2026 English',
      });
    expect(putSite.status).toBe(200);
    expect(putSite.body.contactEmail).toBe('team@zmarketeer.com');

    const pubEn = await request(ctx.http()).get('/v1/public/content/site?locale=en');
    expect(pubEn.status).toBe(200);
    expect(pubEn.headers['cache-control']).toContain('s-maxage=60');
    expect(pubEn.body.site.tagline).toBe('English tagline');
    expect(pubEn.body.navigation.header).toEqual([
      { label: 'Features', routeKey: null, href: '#features', sortOrder: 0 },
    ]);
    expect(pubEn.body.contactChannels).toEqual([
      {
        label: 'Sales',
        value: 'sales@zmarketeer.com',
        href: 'mailto:sales@zmarketeer.com',
        badge: 'Fast',
        badgeVariant: 'primary',
        sortOrder: 0,
      },
    ]);

    for (const action of ['cms.navigation.updated', 'cms.contact.updated', 'cms.site.updated']) {
      const audits = await ctx.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, action));
      expect(audits).toHaveLength(1);
    }

    // Missing cms_site_settings row falls back to DEFAULT_CMS_SITE_SETTINGS.
    await ctx.db.delete(schema.cmsSiteSettings);
    const pubFallback = await request(ctx.http()).get('/v1/public/content/site?locale=ar');
    expect(pubFallback.status).toBe(200);
    expect(pubFallback.body.site.contactEmail).toBe(DEFAULT_CMS_SITE_SETTINGS.contactEmail);
  });

  it.each([
    ['both routeKey and href set', { routeKey: 'home', href: '#top' }],
    ['neither routeKey nor href set', { routeKey: null, href: null }],
    ['unknown routeKey', { routeKey: 'blog', href: null }],
    ['javascript: href', { routeKey: null, href: 'javascript:alert(1)' }],
  ])('rejects navigation item with %s', async (_label, target) => {
    const res = await request(ctx.http())
      .put('/v1/admin/cms/navigation')
      .set(auth)
      .send({
        header: [{ labelAr: 'أ', labelEn: 'A', ...target, sortOrder: 0, enabled: true }],
        footerPlatform: [],
        footerLegal: [],
      });
    expect(res.status).toBe(400);
  });

  it.each([
    ['javascript: protocol', 'javascript:alert(1)'],
    ['plain http:// protocol', 'http://example.com'],
    ['data: URI', 'data:text/html,hi'],
  ])('rejects contact channel href using %s', async (_label, href) => {
    const res = await request(ctx.http())
      .put('/v1/admin/cms/contact')
      .set(auth)
      .send({
        channels: [
          {
            labelAr: 'أ',
            labelEn: 'A',
            valueAr: 'v',
            valueEn: 'v',
            href,
            badgeAr: 'b',
            badgeEn: 'b',
            badgeVariant: 'PRIMARY',
            sortOrder: 0,
            enabled: true,
          },
        ],
      });
    expect(res.status).toBe(400);
  });
});
