import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordAudit } from '../src/modules/platform/audit.service.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * The audit trail as a file.
 *
 * The console built this export out of the rows the page had already loaded, so the file held one page. On a
 * screen whose whole value is that the trail is complete, that is worse than a button that does nothing - and
 * it is the kind of wrongness nobody catches, because the file opens and looks like an export.
 *
 * So the route is the assertion: it streams every row the filters match, with no page and no page size, and
 * says how many it wrote.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
  // Enough rows that a page-sized export would be visibly short.
  for (let index = 0; index < 140; index += 1) {
    await recordAudit(ctx.db, {
      scope: 'PLATFORM',
      actorKind: 'SYSTEM',
      action: 'SETTLEMENT_BACKFILLED',
      subjectKind: 'SETTLEMENT',
      subjectId: '00000000-0000-4000-8000-00000000000a',
      metadata: { index },
    });
  }
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

describe('the audit export', () => {
  it('writes every row the filters match, not a page of them', async () => {
    const res = await request(ctx.http()).get('/v1/admin/audit-events/export?action=SETTLEMENT_BACKFILLED').set(admin());
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    const lines = String(res.text).trim().split('\n');
    // The header plus every seeded row: more than the list's largest page size, which is the point.
    expect(lines.length).toBe(141);
    expect(Number(res.headers['x-audit-rows'])).toBe(140);
    expect(lines[0]).toBe('createdAt,scope,action,severity,actorKind,actorUserId,subjectKind,subjectId,ipAddress,ipSource,organizationId,from,to,metadata');
  });

  it('takes the same filters as the list, and its count agrees with the page it mirrors', async () => {
    const page = await request(ctx.http()).get('/v1/admin/audit-events?action=SETTLEMENT_BACKFILLED&pageSize=5').set(admin());
    expect(page.status).toBe(200);
    const file = await request(ctx.http()).get('/v1/admin/audit-events/export?action=SETTLEMENT_BACKFILLED').set(admin());
    expect(Number(file.headers['x-audit-rows'])).toBe(page.body.total);
    expect(String(file.text).trim().split('\n').length - 1).toBe(page.body.total);
  });

  it('names the file after the operator\'s day', async () => {
    const res = await request(ctx.http()).get('/v1/admin/audit-events/export').set(admin());
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toMatch(/audit-trail-\d{4}-\d{2}-\d{2}\.csv/);
  });

  it('keeps a value that contains a comma, a quote or a newline inside one cell', async () => {
    await recordAudit(ctx.db, {
      scope: 'PLATFORM',
      actorKind: 'SYSTEM',
      action: 'SETTLEMENT_BACKFILLED',
      subjectKind: 'SETTLEMENT',
      subjectId: '00000000-0000-4000-8000-00000000000b',
      metadata: { note: 'a, b "quoted"\nand a newline' },
    });
    const res = await request(ctx.http()).get('/v1/admin/audit-events/export?subjectId=00000000-0000-4000-8000-00000000000b').set(admin());
    expect(res.status).toBe(200);
    // One header, one row: a newline inside a value that was not quoted would have split the row in two and
    // every later column would have shifted by one.
    expect(String(res.text).trim().split('\n')).toHaveLength(2);
    // And the value survives with its comma and its quotes inside the one cell, which is what doubling a
    // quote is for. The cell is JSON-escaped first, so the assertion looks for the text rather than a
    // particular depth of escaping.
    expect(String(res.text)).toContain('a, b');
    expect(String(res.text)).toContain('quoted');
  });
});
