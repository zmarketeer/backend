import { readFileSync } from 'node:fs';
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { PASSWORD, createTestApp, seededContext, type TestCtx } from './helpers.js';
import { buildDocument } from '../src/bootstrap.js';
import { tokenPairSchema, signupResponseSchema } from '../src/modules/auth/auth.service.js';
import { taxonomyResponse } from '../src/modules/platform/taxonomy.controller.js';
import { settingsSchemas } from '../src/modules/platform/settings.service.js';

type Op = Record<string, any>;

// A POST with no body is a decision the call itself carries. Approving a price is the same shape as
// accepting or declining: the number being approved is the one already stored on the invitation, so
// there is nothing for the caller to send and nothing for it to disagree with.
const BODYLESS_POSTS = new Set([
  'post /v1/influencer/invitations/{id}/accept',
  // Making a saved payout method the default names the row in the path; the call is the whole choice.
  'post /v1/influencer/wallet/payout-methods/{id}/default',
  // The brand's twin of that: the method is in the path and the call is the whole choice.
  'post /v1/brand/payment-methods/{id}/default',
  'post /v1/influencer/invitations/{id}/decline',
  'post /v1/brand/campaigns/{id}/invitations/{invitationId}/approve-price',
  // Approving a self-signed-up influencer carries no argument either: the profile being approved is
  // the one in the path, and the decision is the call.
  'post /v1/admin/influencers/{id}/approve',
  // Recording that a person reviewed a brand's closure request is a timestamp and an admin, both of which the
  // session supplies: the request is in the path and the call is the whole fact.
  'post /v1/admin/brands/{brandId}/closure-requests/{requestId}/review',
  // Opening a conversation and marking one read are the same shape: the thread is in the path and the
  // call is the whole decision. There is nothing for a caller to send that the server would not
  // ignore, so there is no body to describe.
  'post /v1/admin/conversations/with/influencer/{influencerId}',
  'post /v1/admin/conversations/with/brand/{brandId}',
  'post /v1/admin/conversations/{id}/read',
  // The test notification addresses the caller and nobody else: there is no recipient to send, because the
  // account making the call is the account whose devices it reaches. A body here would be a second way to say
  // who the target is, and the two could disagree.
  // Asking a worker to run now names it in the path and the call is the whole request: the queue is the one in the
  // path, and there is nothing else to send.
  'post /v1/admin/workers/{id}/run',
  'post /v1/notifications/test',
  // A verification asks the provider about the key already stored: there is nothing for the caller to send,
  // and accepting a secret here would be a second way to write one without the write path's checks.
  'post /v1/admin/scraping-accounts/{id}/verify',
  'post /v1/brand/conversations/with/platform',
  'post /v1/brand/conversations/with/{influencerId}',
  'post /v1/brand/conversations/{id}/read',
  'post /v1/influencer/conversations/support',
  // Approving a verification request carries no argument: the request in the path is the decision.
  'post /v1/admin/verification-requests/{id}/approve',
  'post /v1/influencer/conversations/{id}/read',
  // Pairing and unlinking ask the worker for something and answer with the current state; there is
  // nothing for the console to send, and the request itself is the whole call.
  'post /v1/admin/whatsapp/pair',
  'post /v1/admin/whatsapp/unlink',
  // Publishing or discarding a CMS draft acts on the page/locale in the path with no body arguments.
  'post /v1/admin/cms/pages/{pageKey}/{locale}/publish',
  'post /v1/admin/cms/pages/{pageKey}/{locale}/discard-draft',
]);
const VERBS = ['get', 'post', 'put', 'patch', 'delete'];

function operations(doc: any): Array<{ key: string; path: string; verb: string; op: Op }> {
  const out: Array<{ key: string; path: string; verb: string; op: Op }> = [];
  for (const [path, item] of Object.entries(doc.paths ?? {}) as Array<[string, Record<string, Op>]>) {
    for (const verb of VERBS) {
      if (item[verb]) out.push({ key: `${verb} ${path}`, path, verb, op: item[verb] });
    }
  }
  return out;
}

// A schema in whatever the operation says it produces: almost everything is JSON, and a download that
// streams CSV documents a string under text/csv rather than pretending to answer JSON.
function successSchema(op: Op): any {
  for (const [status, response] of Object.entries(op.responses ?? {}) as Array<[string, any]>) {
    if (!status.startsWith('2')) continue;
    const media = Object.values(response?.content ?? {}) as Array<{ schema?: unknown }>;
    const withSchema = media.find((entry) => entry?.schema);
    if (withSchema) return withSchema.schema;
  }
  return null;
}

describe('openapi document', () => {
  let ctx: TestCtx;
  let doc: any;

  beforeAll(async () => {
    ctx = await createTestApp();
    await seededContext(ctx, 2);
    doc = buildDocument(ctx.app);
  }, 60000);

  afterAll(async () => {
    await ctx?.close();
  });

  /**
   * `openapi.json` is what the admin app generates its types from, so a file that lags the routes is
   * worse than no file: it looks authoritative and the screens silently miss whole endpoints. This
   * fails when the file and the routes disagree; `pnpm openapi` rewrites it.
   */
  /**
   * The one field in the document that is not a function of the code alone.
   *
   * `socialSinceYear` is capped at the current year - a real rule, because a year that has not happened yet is
   * not a year she started posting. So the generated document moves on the first of January and this comparison
   * would fail with no commit behind it, which is exactly what happened on 1 January 2027.
   *
   * Freezing the rule to a constant is not a fix: it would start accepting a year that has not arrived. So the
   * comparison neutralises this one field, named rather than pattern-matched, and the test below it asserts the
   * ceiling is still the current year - the rule alive, rather than the rule absent.
   */
  const CLOCK_DERIVED_SCHEMA = 'InfluencerMeController_update_Body';
  const CLOCK_DERIVED_FIELD = 'socialSinceYear';

  const clockFieldBranches = (document: any): any[] => {
    const schema = document?.components?.schemas?.[CLOCK_DERIVED_SCHEMA];
    const branches = schema?.properties?.[CLOCK_DERIVED_FIELD]?.anyOf;
    return Array.isArray(branches) ? branches : [];
  };

  const withClockNeutralised = (document: any): any => {
    const copy = structuredClone(document);
    for (const branch of clockFieldBranches(copy)) {
      if (typeof branch?.maximum === 'number') branch.maximum = 'CURRENT_YEAR';
    }
    return copy;
  };

  it('matches the committed openapi.json', () => {
    const committed = JSON.parse(readFileSync(new URL('../openapi.json', import.meta.url), 'utf8'));
    expect(withClockNeutralised(committed)).toEqual(withClockNeutralised(doc));
  });

  it('caps social-since year at the current year rather than at whatever the file was generated in', () => {
    const ceilings = clockFieldBranches(doc)
      .map((branch) => branch?.maximum)
      .filter((value) => typeof value === 'number');
    expect(ceilings).toEqual([new Date().getUTCFullYear()]);
  });

  /**
   * The same ceiling, read out of the committed file.
   *
   * The two tests above cannot see a stale artifact. The comparison neutralises this field on both sides, so it
   * is blind to it by design; the alive test reads the freshly generated document, which is right whatever the
   * committed file says. Together they stay green while `openapi.json` ships a ceiling from a year that has
   * passed - and the admin app generates its validators from that file, so it would reject a current year the
   * server accepts. This reads the artifact itself, which is the only way the artifact is watched at all.
   */
  it('caps it in the committed openapi.json too, so a stale artifact cannot ship green', () => {
    const committed = JSON.parse(readFileSync(new URL('../openapi.json', import.meta.url), 'utf8'));
    const ceilings = clockFieldBranches(committed)
      .map((branch) => branch?.maximum)
      .filter((value) => typeof value === 'number');
    expect(ceilings).toEqual([new Date().getUTCFullYear()]);
  });

  it('describes a response schema for every operation', () => {
    const missing = operations(doc).filter((o) => !successSchema(o.op));
    expect(missing.map((o) => o.key)).toEqual([]);
  });

  it('describes a request body for every operation that takes one', () => {
    const missing = operations(doc)
      .filter((o) => ['post', 'put', 'patch'].includes(o.verb))
      .filter((o) => !BODYLESS_POSTS.has(o.key))
      // A JSON body, or a documented multipart one: the upload takes the file's bytes in a form, and
      // that is what its document says, so a rule that only knew JSON would call it undocumented.
      .filter((o) => !o.op.requestBody?.content?.['application/json']?.schema)
      .filter((o) => !o.op.requestBody?.content?.['multipart/form-data']?.schema);
    expect(missing.map((o) => o.key)).toEqual([]);
  });

  it('names every platform setting the service can return', () => {
    // The console reads this response as the list of settings there are. A key the service returns
    // but the document does not name is a screen nobody builds, which is how follower bands and
    // industries went unbuilt while the service had served them all along.
    const op = operations(doc).find((o) => o.key === 'get /v1/admin/settings')!.op;
    const schema = successSchema(op);
    const resolved = schema?.$ref ? doc.components.schemas[schema.$ref.split('/').pop()!] : schema;
    const documented = Object.keys(resolved?.properties ?? {}).sort();
    // `unreadable` is the envelope field that names a key the schema no longer accepts; every other
    // property is a setting. A property that is neither is an undocumented field on the response.
    expect(documented.filter((name) => name !== 'unreadable')).toEqual(Object.keys(settingsSchemas).sort());
    expect(documented, 'the response names the keys it could not read').toContain('unreadable');
  });

  it('declares every path parameter the route carries', () => {
    const problems: string[] = [];
    for (const { key, path, op } of operations(doc)) {
      const inPath = [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
      const declared = (op.parameters ?? []).filter((p: any) => p.in === 'path').map((p: any) => p.name);
      for (const name of inPath) {
        if (!declared.includes(name)) problems.push(`${key} is missing path parameter ${name}`);
      }
      for (const name of declared) {
        if (!inPath.includes(name)) problems.push(`${key} declares a path parameter the route does not carry: ${name}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('declares the query string of every operation that reads one', () => {
    // These handlers read @Query; a query parameter that is not declared is a parameter the
    // generated client cannot send, which is how the download endpoint lost its `key`.
    const expected: Record<string, string[]> = {
      'get /v1/brand/uploads/download': ['key'],
      // The upload door takes the file in the body and, optionally, which area of the brand's prefix it
      // belongs to. Absent means "coverage", which is what every caller sent before the logo existed.
      'post /v1/brand/uploads/object': ['area'],
      'get /v1/notifications': ['category', 'from', 'to', 'search', 'unread', 'page', 'pageSize'],
      // The console's notification centre: the same journal, paged, with the period the screen offers.
      'get /v1/admin/notifications': ['page', 'pageSize', 'from', 'to', 'search', 'unread', 'category', 'categories'],
      // The directory narrows by country and by الفئة as well: the console's screen draws five filters and the
      // route served three, so the two an organization actually works with had no way in.
      'get /v1/admin/influencers': ['page', 'pageSize', 'q', 'licenseStatus', 'isVerified', 'approvalStatus', 'contentProfile', 'platform', 'tier', 'countryCode', 'followerBand'],
      'get /v1/brand/campaigns': ['status'],
      'get /v1/brand/branches/search': ['page', 'pageSize', 'q'],
      'get /v1/brand/team/roster': ['page', 'pageSize', 'status'],
      'get /v1/brand/team/members': ['page', 'pageSize'],
      'get /v1/brand/team/invites': ['page', 'pageSize', 'status'],
      // The campaign list is filtered by what the campaign asks for, so the chip row can send it.
      'get /v1/brand/campaigns/search': ['page', 'pageSize', 'q', 'status', 'type'],
      'get /v1/brand/coverages/search': ['status', 'campaignId', 'platform', 'page', 'pageSize'],
      // The clients list narrows by search, country, industry and the active state the console's نشط/موقوف
      // select filters on. That state is `is_active`, which the list has always returned - the filter was the
      // missing half, not the column.
      'get /v1/admin/organizations': ['page', 'pageSize', 'q', 'countryCode', 'industry', 'isActive'],
      // The download takes the same four filters and neither of the list's paging fields: the file is every
      // matching row, so a page parameter is not a thing it could honour.
      'get /v1/admin/organizations/export': ['q', 'countryCode', 'industry', 'isActive'],
      // The staff list is paged and nothing else: the platform has one staff role, so there is no role
      // filter to describe until there is a second one.
      'get /v1/admin/staff': ['page', 'pageSize'],
      'get /v1/admin/brands': ['page', 'pageSize', 'organizationId', 'industry'],
      'get /v1/admin/branches': ['page', 'pageSize', 'organizationId'],
      // The campaign list narrows by status and by the client it belongs to: the clients row asks for one
      // organization's campaigns, and the total has to be that client's total for the number to mean anything.
      'get /v1/admin/campaigns': ['page', 'pageSize', 'status', 'organizationId'],
      // The coverage queue takes an influencer filter: coverages carry both the campaign and the person,
      // so a person's own rows are read from here rather than through a campaign filter invented for it.
      // The admin queue narrows by campaign, because the campaign page draws its own coverages: a key the
      // schema does not name is dropped, which is how three campaigns came to show the same count (#586).
      'get /v1/admin/coverages': ['page', 'pageSize', 'status', 'platform', 'influencerId', 'campaignId'],
      // The delivery read is paged and can be narrowed to the status the operator is chasing.
      'get /v1/admin/push-deliveries': ['page', 'pageSize', 'status'],
      'get /v1/admin/payments': ['status'],
      // The withdrawal queue is read one state at a time: the requests waiting on a decision are the
      // screen, and the decided ones are its history.
      'get /v1/admin/withdrawals': ['status'],
      // One worker's recent runs: the block shows the last few, and the caller says how many.
      'get /v1/admin/workers/{id}/runs': ['limit'],
      'get /v1/admin/verification-requests': ['status', 'page', 'pageSize'],
      // The discovery rail refills its city select when the country changes.
      // Saved groups: the list is paged, and a group's members are read a page at a time.
      'get /v1/brand/influencer-groups': ['page', 'pageSize'],
      'get /v1/brand/influencer-groups/{id}': ['page', 'pageSize'],
      // The group's second tab: the campaigns it has been part of, a page at a time.
      'get /v1/brand/influencer-groups/{id}/campaigns': ['page', 'pageSize'],
      'get /v1/brand/influencers/cities': ['country'],
      'get /v1/brand/influencers/{id}/channels': ['days'],
      'get /v1/brand/campaigns/{id}/series': ['days'],
      // The reset page asks before the person types, so a dead link is not discovered after the work.
      'get /v1/auth/reset-password/check': ['token'],
      // Chat: every inbox is paged and searchable by the counterpart's name, and a thread is read a
      // page at a time backwards from the newest message.
      // The campaign select at the top of the thread list filters on the campaign the thread is about.
      'get /v1/admin/conversations': ['kind', 'q', 'page', 'pageSize', 'campaignId', 'unread'],
      'get /v1/brand/conversations': ['kind', 'q', 'page', 'pageSize', 'campaignId', 'unread'],
      'get /v1/influencer/conversations': ['kind', 'q', 'page', 'pageSize', 'campaignId', 'unread'],
      'get /v1/admin/conversations/{id}/messages': ['before', 'limit'],
      'get /v1/brand/conversations/{id}/messages': ['before', 'limit'],
      'get /v1/influencer/conversations/{id}/messages': ['before', 'limit'],
      // An attachment is read through the thread's own door, which names the object in the query.
      'get /v1/admin/conversations/{id}/attachments': ['key'],
      'get /v1/brand/conversations/{id}/attachments': ['key'],
      'get /v1/influencer/conversations/{id}/attachments': ['key'],
      // The audit trail is read by both audiences, and each narrows the same page: the platform over
      // every row, a brand over its own organization, which is why the query is one shape on both.
      'get /v1/admin/audit-events': ['scope', 'action', 'subjectKind', 'subjectId', 'actorUserId', 'from', 'to', 'severity', 'page', 'pageSize'],
      'get /v1/brand/audit-events': ['scope', 'action', 'subjectKind', 'subjectId', 'actorUserId', 'from', 'to', 'severity', 'page', 'pageSize'],
      // The export takes the same filters and no paging: it writes every row, so it must not declare two
      // parameters it would ignore. That difference is the whole reason the route exists.
      'get /v1/admin/audit-events/export': ['scope', 'action', 'subjectKind', 'subjectId', 'actorUserId', 'from', 'to', 'severity'],
      // The severity breakdown takes the same filters and answers one number per level, so a tile costs one
      // request instead of an export. It reads no page: there is nothing to page through.
      'get /v1/admin/audit-events/severity-totals': ['scope', 'action', 'subjectKind', 'subjectId', 'actorUserId', 'from', 'to', 'severity'],
      // The action breakdown takes the same filters and no paging: a tile counts every matching row, so a page
      // parameter would be a lie about what the number covers.
      'get /v1/admin/audit-events/counts': ['scope', 'action', 'subjectKind', 'subjectId', 'actorUserId', 'from', 'to', 'severity'],
      // The billing page asks for the campaigns it is about to draw in one request, so the query is the list
      // itself - comma separated, because a repeated parameter would be a list the document cannot describe.
      'get /v1/brand/campaign-payment-summaries': ['ids'],
      // The money report is one window: the period is the whole query, and every figure inside it is per
      // currency, so there is no page to send and no single-currency filter to offer.
      'get /v1/admin/reports/money': ['from', 'to'],
      // The WhatsApp conversations are read on the paired line, one page of conversations and one page of a
      // thread. The line is not a query: it is the line that is paired now, and a caller cannot ask for another.
      // The campaign select scopes the paired line to that campaign's invitees, which is the same filter the
      // chat inboxes take - the line is still not a query, it is the line that is paired now.
      'get /v1/admin/whatsapp/conversations': ['limit', 'campaignId'],
      'get /v1/admin/whatsapp/conversations/{jid}/messages': ['limit'],
      // Public website CMS reads require the locale in the query string.
      'get /v1/public/content/site': ['locale'],
      'get /v1/public/content/pages/{pageKey}': ['locale'],
    };
    const found: Record<string, string[]> = {};
    for (const { key, op } of operations(doc)) {
      const query = (op.parameters ?? []).filter((p: any) => p.in === 'query').map((p: any) => p.name);
      if (query.length) found[key] = query.sort();
    }
    expect(found).toEqual(Object.fromEntries(Object.entries(expected).map(([k, v]) => [k, [...v].sort()])));
  });

  it('shows the login body as two required fields and never the password hash', () => {
    const login = doc.paths['/v1/auth/login'].post;
    const bodyRef = login.requestBody.content['application/json'].schema.$ref.split('/').pop();
    const body = doc.components.schemas[bodyRef];
    expect(Object.keys(body.properties).sort()).toEqual(['email', 'password']);
    expect(body.required.sort()).toEqual(['email', 'password']);
    expect(body.properties.email.format).toBe('email');

    const responseRef = login.responses['200'].content['application/json'].schema.$ref.split('/').pop();
    const response = doc.components.schemas[responseRef];
    expect(Object.keys(response.properties).sort()).toEqual(['accessToken', 'expiresIn', 'refreshToken']);
    expect(JSON.stringify(response)).not.toContain('passwordHash');
    // The swagger UI reads `example`, not the JSON-Schema `examples` array, so the hoist must
    // reach the document; without it the field renders as the maximum, which reads like a bug.
    expect(response.properties.expiresIn.example).toBe(900);
    expect(response.properties.expiresIn.example).toBeLessThan(response.properties.expiresIn.maximum);
  });

  it('returns the login body the schema describes', async () => {
    const res = await request(ctx.http()).post('/v1/auth/login').send({ email: 'owner1@zmarketeer.com', password: PASSWORD });
    expect(res.status).toBe(200);
    expect(() => tokenPairSchema.parse(res.body)).not.toThrow();
  });

  it('returns the signup body the schema describes', async () => {
    const res = await request(ctx.http())
      .post('/v1/auth/signup')
      .send({
        email: `contract-${Date.now()}@example.com`,
        password: PASSWORD,
        fullName: 'Contract Check',
        organizationName: 'Contract Org',
        brandName: 'Contract Brand',
        countryCode: 'EG',
      });
    expect(res.status).toBe(201);
    expect(() => signupResponseSchema.parse(res.body)).not.toThrow();
  });

  it('returns the public taxonomy the schema describes', async () => {
    const res = await request(ctx.http()).get('/v1/public/taxonomy');
    expect(res.status).toBe(200);
    expect(() => taxonomyResponse.parse(res.body)).not.toThrow();
    // The codes are wire values; the titles are what a person reads, and both languages are present.
    expect(res.body.categories[0]).toEqual({
      code: expect.any(String),
      labelAr: expect.any(String),
      labelEn: expect.any(String),
      parentCode: null,
    });
  });
});
