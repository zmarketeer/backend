import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../src/db/schema/index.js';
import { DEFAULT_CMS_PAGES } from '../src/modules/cms/cms-defaults.js';
import { hasUnpublishedChanges } from '../src/modules/cms/cms.service.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

describe('CMS page draft, publish, discard, and public read lifecycle', () => {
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
