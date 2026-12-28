import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordAudit } from '../src/modules/platform/audit.service.js';
import { severityOf } from '../src/modules/platform/audit-severity.js';
import { createTestApp, headers, seededContext, type TestCtx } from './helpers.js';

/**
 * The two columns the console's audit screen draws and had nothing to source: the caller's address, and how
 * bad the row is.
 *
 * The address is captured from the request and stored; the level is computed from the action code at read
 * time. The difference matters and is what these tests are about: an address is evidence that cannot be
 * reconstructed later, and a level is a judgement that should improve across the whole trail rather than
 * only for rows written after the improvement.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 6);
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

async function auditRows(action: string) {
  const res = await request(ctx.http()).get('/v1/admin/audit-events?pageSize=50').set(admin());
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.items.filter((row: any) => row.action === action);
}

describe('the address a row was written from', () => {
  it('records the address Cloudflare reports for the request that wrote the row', async () => {
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(headers(seed.ownerToken, seed.brandId))
      .set('cf-connecting-ip', '203.0.113.9')
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'من عنوان', startsOn: '2026-12-21', endsOn: '2026-12-30', budget: 1000, landingUrl: 'https://example.com/a' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    const rows = await auditRows('CAMPAIGN_CREATED');
    const mine = rows.find((row: any) => row.subjectId === created.body.id);
    expect(mine?.ipAddress).toBe('203.0.113.9');
    // And where it came from, because a header is only what the edge reported: the row says so rather than
    // presenting an unlabelled claim as evidence.
    expect(mine?.ipSource).toBe('CF_HEADER');
  });

  it('falls back to the first hop of x-forwarded-for, and never to the proxy in front of us', async () => {
    const created = await request(ctx.http())
      .post('/v1/brand/campaigns')
      .set(headers(seed.ownerToken, seed.brandId))
      .set('x-forwarded-for', '198.51.100.7, 10.0.0.1')
      .send({ deliverables: [{ key: 'post', platform: 'instagram', format: 'story', quantity: 1 }], name: 'من وكيل', startsOn: '2026-12-21', endsOn: '2026-12-30', budget: 1000, landingUrl: 'https://example.com/b' });
    expect(created.status).toBe(201);

    const rows = await auditRows('CAMPAIGN_CREATED');
    const mine = rows.find((row: any) => row.subjectId === created.body.id);
    expect(mine?.ipAddress).toBe('198.51.100.7');
    expect(mine?.ipSource).toBe('FORWARDED');
  });

  it('leaves it null for a row written outside a request, rather than inventing one', async () => {
    // A scheduled sweep has no caller. The row is written the same way, and the address it does not have is
    // null rather than a placeholder.
    await recordAudit(ctx.db, { scope: 'PLATFORM', actorKind: 'SYSTEM', action: 'SETTLEMENT_BACKFILLED', subjectKind: 'SETTLEMENT', subjectId: '00000000-0000-4000-8000-000000000001' });
    const rows = await auditRows('SETTLEMENT_BACKFILLED');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((entry: any) => entry.ipAddress === null)).toBe(true);
    expect(rows.every((entry: any) => entry.ipSource === null)).toBe(true);
  });
});

describe('how bad a row is', () => {
  it('is on the wire for every row', async () => {
    const rows = await auditRows('CAMPAIGN_CREATED');
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(['INFO', 'WARNING', 'CRITICAL']).toContain(row.severity);
  });

  it('calls a money record without its evidence critical, a person\'s decision a warning, and an ordinary edit info', () => {
    expect(severityOf('PAYMENT_FIGURES_UNREPRODUCIBLE')).toBe('CRITICAL');
    expect(severityOf('SETTLEMENT_ACCRUED_WITHOUT_APPROVAL')).toBe('CRITICAL');
    expect(severityOf('PAYMENT_REJECTED')).toBe('WARNING');
    expect(severityOf('MEMBER_REMOVED')).toBe('WARNING');
    expect(severityOf('CAMPAIGN_CREATED')).toBe('INFO');
    expect(severityOf('ORGANIZATION_UPDATED')).toBe('INFO');
  });

  it('never lets an unclassified action arrive as critical by accident', () => {
    // A new code that nobody classified is INFO. That is the safe direction: a security tile that fills up
    // with ordinary rows teaches people to ignore it.
    expect(severityOf('SOMETHING_NOBODY_HAS_CLASSIFIED_YET')).toBe('INFO');
  });
});
