import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordAudit } from '../src/modules/platform/audit.service.js';
import { CRITICAL_ACTIONS, WARNING_ACTIONS, severityOf } from '../src/modules/platform/audit-severity.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * The trail filtered by how bad a row is, and counted by the same judgement.
 *
 * The console's security tile needs a number of critical rows, and the two ways to get it without this are both
 * wrong: download the CSV and count (a KPI that costs a full export on every page load) or page the list and count
 * in the browser (a KPI that is one page's worth of rows). So the level becomes a filter on the list - which the
 * export inherits for free - and one route answers all three totals in a single grouped read.
 *
 * The lists themselves live in one module. If a test retyped the codes here it would pass while the screen and the
 * API disagreed about which rows are the security ones, which is the failure this file is meant to catch.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

const criticalAction = CRITICAL_ACTIONS[0];
const warningAction = WARNING_ACTIONS[0];
const infoAction = 'CAMPAIGN_CREATED';

const write = (action: string, subjectId: string) =>
  recordAudit(ctx.db, {
    scope: 'PLATFORM',
    actorKind: 'SYSTEM',
    action,
    subjectKind: 'CAMPAIGN',
    subjectId,
    metadata: { action },
  });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
  // One row at each level, in the same subject so the only difference between them is the classification.
  await write(criticalAction, '00000000-0000-4000-8000-0000000000c1');
  await write(warningAction, '00000000-0000-4000-8000-0000000000c2');
  await write(infoAction, '00000000-0000-4000-8000-0000000000c3');
  await write(infoAction, '00000000-0000-4000-8000-0000000000c4');
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

describe('the audit list filtered by severity', () => {
  it('returns only the rows at that level, and counts only those', async () => {
    const critical = await request(ctx.http()).get('/v1/admin/audit-events?severity=CRITICAL&pageSize=100').set(admin());
    expect(critical.status, String(critical.text).slice(0, 300)).toBe(200);
    expect(critical.body.items.map((row: { action: string }) => row.action)).toContain(criticalAction);
    // Every row on the page really is critical: the filter is the classification, not a code the caller guessed.
    expect(critical.body.items.every((row: { severity: string }) => row.severity === 'CRITICAL')).toBe(true);
    expect(critical.body.total).toBe(critical.body.items.length);

    const warning = await request(ctx.http()).get('/v1/admin/audit-events?severity=WARNING&pageSize=100').set(admin());
    expect(warning.body.items.every((row: { severity: string }) => row.severity === 'WARNING')).toBe(true);
    expect(warning.body.items.map((row: { action: string }) => row.action)).toContain(warningAction);
  });

  it('treats INFO as everything nobody classified, which is not the same as "no filter"', async () => {
    const info = await request(ctx.http()).get('/v1/admin/audit-events?severity=INFO&pageSize=100').set(admin());
    const all = await request(ctx.http()).get('/v1/admin/audit-events?pageSize=100').set(admin());
    expect(info.status).toBe(200);
    expect(info.body.items.every((row: { severity: string }) => row.severity === 'INFO')).toBe(true);
    // The unfiltered list is larger: an INFO filter that quietly matched everything would pass the line above.
    expect(info.body.total).toBeLessThan(all.body.total);
  });

  it('refuses a level the classification does not have, instead of returning the whole trail', async () => {
    const res = await request(ctx.http()).get('/v1/admin/audit-events?severity=SEVERE').set(admin());
    // A filter that silently matches everything is the failure this guard exists for: the screen would show a
    // chip, the list would be the whole platform, and nothing would say so.
    expect(res.status).toBe(400);
  });
});

describe('the audit export under a severity filter', () => {
  it('carries the filter, so the file matches the page it was taken from', async () => {
    const page = await request(ctx.http()).get('/v1/admin/audit-events?severity=CRITICAL&pageSize=100').set(admin());
    const file = await request(ctx.http()).get('/v1/admin/audit-events/export?severity=CRITICAL').set(admin());
    expect(file.status).toBe(200);
    expect(Number(file.headers['x-audit-rows'])).toBe(page.body.total);
    const rows = String(file.text).trim().split('\n').slice(1);
    // The severity column is the fourth field in every row, so the file can be read without trusting its name.
    expect(rows.every((line) => line.split(',')[3] === 'CRITICAL')).toBe(true);
  });
});

describe('the severity totals', () => {
  it('answers all three levels in one call, and they add up to the unfiltered total', async () => {
    const totals = await request(ctx.http()).get('/v1/admin/audit-events/severity-totals').set(admin());
    const all = await request(ctx.http()).get('/v1/admin/audit-events?pageSize=1').set(admin());
    expect(totals.status, String(totals.text).slice(0, 300)).toBe(200);
    for (const level of ['INFO', 'WARNING', 'CRITICAL', 'total'] as const) {
      // A number, not a missing field: `toMatchObject` with `expect.any` would pass on an undefined key.
      expect(typeof totals.body[level], level).toBe('number');
    }
    expect(totals.body.CRITICAL).toBeGreaterThanOrEqual(1);
    expect(totals.body.WARNING).toBeGreaterThanOrEqual(1);
    expect(totals.body.total).toBe(totals.body.INFO + totals.body.WARNING + totals.body.CRITICAL);
    // The same number the list reports, from a different query: the tile and the page cannot disagree.
    expect(totals.body.total).toBe(all.body.total);
  });

  it('honours the other filters, so the breakdown is what the screen narrowed to', async () => {
    const totals = await request(ctx.http()).get('/v1/admin/audit-events/severity-totals?subjectId=00000000-0000-4000-8000-0000000000c3').set(admin());
    expect(totals.status).toBe(200);
    expect(totals.body.total).toBe(1);
    expect(totals.body.INFO).toBe(1);
    expect(totals.body.CRITICAL).toBe(0);
  });

  it('keeps the classification in one place, so the sets cannot drift', () => {
    // The route classifies with the same function the rows are labelled with. If these ever disagree, the tile is
    // counting something other than what the list shows - so the check is that the function is the source.
    expect(severityOf(criticalAction)).toBe('CRITICAL');
    expect(severityOf(warningAction)).toBe('WARNING');
    expect(severityOf(infoAction)).toBe('INFO');
    expect(CRITICAL_ACTIONS.filter((action) => severityOf(action) !== 'CRITICAL')).toEqual([]);
    expect(WARNING_ACTIONS.filter((action) => severityOf(action) !== 'WARNING')).toEqual([]);
  });
});
