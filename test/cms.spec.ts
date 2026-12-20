import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../src/db/schema/index.js';
import { DEFAULT_CMS_PAGES, DEFAULT_CMS_SITE_SETTINGS } from '../src/modules/cms/cms-defaults.js';
import { hasUnpublishedChanges } from '../src/modules/cms/cms.service.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * The CMS: its defaults, the navigation and contact blocks, the page lifecycle, and who may touch any of it.
 *
 * Three files used to hold this, each booting its own application and seeding its own database to assert a handful of
 * rules. They are one surface - every case here reads or writes the same pages, navigation and contact channels - so
 * they are one file with one application. The saving is real: an app boot and a seed per file, and there were three.
 *
 * Nothing was dropped in the move. Where a case needed a token that the shared seed does not hand out, it is taken
 * from the same seeded context rather than from a second application.
 */
let ctx: TestCtx;
let auth: { Authorization: string };
let tokens: { adminToken: string; ownerToken: string; influencerToken: string };

beforeAll(async () => {
  ctx = await createTestApp();
  const seed = await seededContext(ctx, 2);
  tokens = seed;
  auth = { Authorization: `Bearer ${seed.adminToken}` };
}, 120_000);

afterAll(async () => {
  await ctx?.close();
});

describe('CMS navigation, contact channels, and site settings', () => {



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

describe('CMS page draft, publish, discard, and public read lifecycle', () => {



  it('treats reordered JSONB keys as identical and null published as unpublished', () => {
    const draft = { metaTitle: 'Title', metaDescription: 'Desc', content: { a: 1, b: { x: true, y: 'ok' } } };
    const reordered = { content: { b: { y: 'ok', x: true }, a: 1 }, metaDescription: 'Desc', metaTitle: 'Title' };
    expect(hasUnpublishedChanges(draft, reordered)).toBe(false);
    expect(hasUnpublishedChanges(draft, null)).toBe(true);
  });

  it('lists all 12 seeded page-locale pairs with no unpublished changes', async () => {
    const res = await request(ctx.http()).get('/v1/admin/cms/pages').set(auth);
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(12);
    expect(
      res.body.every((row: { seeded: boolean; hasUnpublishedChanges: boolean }) => row.seeded && !row.hasUnpublishedChanges),
    ).toBe(true);
  });

  it('keeps drafts private until publish, avoids duplicate publish audits, and restores published copy on discard', async () => {
    await ctx.db.delete(schema.cmsPages);
    const initialDraft = DEFAULT_CMS_PAGES.contact.en;

    expect((await request(ctx.http()).get('/v1/public/content/pages/contact?locale=en')).status).toBe(404);

    const saveFirst = await request(ctx.http()).put('/v1/admin/cms/pages/contact/en/draft').set(auth).send(initialDraft);
    expect(saveFirst.status).toBe(200);
    expect(saveFirst.body.hasUnpublishedChanges).toBe(true);
    expect(saveFirst.body.publishedAt).toBeNull();
    expect((await request(ctx.http()).get('/v1/public/content/pages/contact?locale=en')).status).toBe(404);

    // Discard before first publish is refused with 400.
    const discardBeforePublish = await request(ctx.http())
      .post('/v1/admin/cms/pages/contact/en/discard-draft')
      .set(auth)
      .send({});
    expect(discardBeforePublish.status).toBe(400);

    // Publish exposes explicit public projection with Cache-Control and no draft fields.
    const publishRes = await request(ctx.http()).post('/v1/admin/cms/pages/contact/en/publish').set(auth).send({});
    expect(publishRes.status).toBe(200);
    expect(publishRes.body.hasUnpublishedChanges).toBe(false);

    const publicRes = await request(ctx.http()).get('/v1/public/content/pages/contact?locale=en');
    expect(publicRes.status).toBe(200);
    expect(publicRes.headers['cache-control']).toContain('s-maxage=60');
    expect(publicRes.body.metaTitle).toBe(initialDraft.metaTitle);
    expect(publicRes.body.draft).toBeUndefined();

    // Re-publishing unchanged draft writes no second audit row.
    await request(ctx.http()).post('/v1/admin/cms/pages/contact/en/publish').set(auth).send({});
    const publishAudits = await ctx.db
      .select()
      .from(schema.auditEvents)
      .where(eq(schema.auditEvents.action, 'cms.page.published'));
    expect(publishAudits).toHaveLength(1);

    // Saving a new draft leaves the public response on the published version until published or discarded.
    const updatedDraft = { ...initialDraft, metaTitle: 'Updated Draft Title' };
    const saveSecond = await request(ctx.http()).put('/v1/admin/cms/pages/contact/en/draft').set(auth).send(updatedDraft);
    expect(saveSecond.body.hasUnpublishedChanges).toBe(true);
    expect((await request(ctx.http()).get('/v1/public/content/pages/contact?locale=en')).body.metaTitle).toBe(
      initialDraft.metaTitle,
    );

    const discardRes = await request(ctx.http()).post('/v1/admin/cms/pages/contact/en/discard-draft').set(auth).send({});
    expect(discardRes.status).toBe(200);
    expect(discardRes.body.hasUnpublishedChanges).toBe(false);

    const detail = await request(ctx.http()).get('/v1/admin/cms/pages/contact/en').set(auth);
    expect(detail.body.draft.metaTitle).toBe(initialDraft.metaTitle);
  });

  it.each([
    ['unknown admin pageKey', '/v1/admin/cms/pages/unknown/ar', true],
    ['unknown admin locale', '/v1/admin/cms/pages/home/fr', true],
    ['unknown public pageKey', '/v1/public/content/pages/unknown?locale=ar', false],
    ['missing public locale query', '/v1/public/content/pages/home', false],
  ])('returns 400 for %s', async (_label, path, useAuth) => {
    const req = request(ctx.http()).get(path);
    const res = useAuth ? await req.set(auth) : await req;
    expect(res.status).toBe(400);
  });

  it('rejects a privacy-policy draft that drops section sec-6', async () => {
    const privacyDoc = structuredClone(DEFAULT_CMS_PAGES['privacy-policy'].en);
    const content = privacyDoc.content as { sections: { id: string }[] };
    content.sections = content.sections.filter((section) => section.id !== 'sec-6');

    const res = await request(ctx.http())
      .put('/v1/admin/cms/pages/privacy-policy/en/draft')
      .set(auth)
      .send(privacyDoc);
    expect(res.status).toBe(400);
  });
});

describe('CMS role gate', () => {
  it('refuses unauthenticated, brand owner, and influencer callers on /v1/admin/cms/*', async () => {
    {
      const { ownerToken, influencerToken, adminToken } = tokens;

      // Unauthenticated -> 401
      const unauth = await request(ctx.http()).get('/v1/admin/cms/pages');
      expect(unauth.status).toBe(401);

      // Brand owner -> 403
      const ownerGet = await request(ctx.http())
        .get('/v1/admin/cms/pages')
        .set({ Authorization: `Bearer ${ownerToken}` });
      expect(ownerGet.status).toBe(403);

      const ownerPut = await request(ctx.http())
        .put('/v1/admin/cms/pages/home/ar/draft')
        .set({ Authorization: `Bearer ${ownerToken}` })
        .send(DEFAULT_CMS_PAGES.home.ar);
      expect(ownerPut.status).toBe(403);

      // Influencer -> 403
      const infPost = await request(ctx.http())
        .post('/v1/admin/cms/pages/home/ar/publish')
        .set({ Authorization: `Bearer ${influencerToken}` })
        .send({});
      expect(infPost.status).toBe(403);

      // Platform admin -> 200
      const adminGet = await request(ctx.http())
        .get('/v1/admin/cms/pages')
        .set({ Authorization: `Bearer ${adminToken}` });
      expect(adminGet.status).toBe(200);

      // Public site endpoint requires no auth
      const pub = await request(ctx.http()).get('/v1/public/content/site?locale=ar');
      expect(pub.status).toBe(200);
    }
  }, 120_000);
});
