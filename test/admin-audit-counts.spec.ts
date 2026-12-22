import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordAudit } from '../src/modules/platform/audit.service.js';
import { CRITICAL_ACTIONS, WARNING_ACTIONS, severityOf } from '../src/modules/platform/audit-severity.js';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';

/**
 * The trail counted by action, so a tile is a number and not a page.
 *
 * The console's trail screen draws tiles that count a subset of actions - the sensitive money actions, the
 * permission and state changes - and neither is a severity bucket: two CRITICAL actions are two tiles. Counting
 * by action once answers every tile the design has drawn and the ones it has not, which is why the read returns
 * the breakdown rather than the two numbers the current frame happens to need.
 *
 * The counts are asserted against the rows this test writes, under the same filters the list takes, so a tile
 * and the page under it cannot disagree about what the screen is narrowed to.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

const critical = CRITICAL_ACTIONS[0];
const warning = WARNING_ACTIONS[0];
const money = 'SETTLEMENT_PAID';

const write = (action: string, subjectId: string) =>
  recordAudit(ctx.db, {
    scope: 'PLATFORM',
    actorKind: 'SYSTEM',
    action,
    subjectKind: 'CAMPAIGN',
    subjectId,
    metadata: {},
  } as never);

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
  // Three of the money action, two critical of another kind, one warning: the counts differ per action and per
  // level, so a read that mixed the two up would not pass by accident.
  await write(money, '00000000-0000-4000-8000-0000000000a1');
  await write(money, '00000000-0000-4000-8000-0000000000a2');
  await write(money, '00000000-0000-4000-8000-0000000000a3');
  await write(critical, '00000000-0000-4000-8000-0000000000b1');
  await write(critical, '00000000-0000-4000-8000-0000000000b2');
  await write(warning, '00000000-0000-4000-8000-0000000000c1');
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

describe('the audit counts by action', () => {
  it('answers one row per action with its count and its severity', async () => {
    const res = await request(ctx.http()).get('/v1/admin/audit-events/counts').set(admin());
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    const items = res.body.items as { action: string; severity: string; count: number }[];
    const money3 = items.find((row) => row.action === money);
    expect(money3, `the money action is missing from ${JSON.stringify(items)}`).toBeDefined();
    expect(money3!.count).toBe(3);
    expect(items.find((row) => row.action === critical)!.count).toBe(2);
    expect(items.find((row) => row.action === warning)!.count).toBe(1);
    // The level travels with the count, and it is the classification's answer rather than a second copy of it.
    for (const row of items) expect(row.severity, `${row.action} carried the wrong level`).toBe(severityOf(row.action));
    // The total is the sum of what it returned, so a screen can print "N actions" without adding up.
    expect(res.body.total).toBe(items.reduce((sum: number, row: { count: number }) => sum + row.count, 0));
  });

  it('counts under the filters the list takes, so a tile and its page agree', async () => {
    const filtered = await request(ctx.http()).get(`/v1/admin/audit-events/counts?action=${money}`).set(admin());
    expect(filtered.status).toBe(200);
    expect(filtered.body.items).toHaveLength(1);
    expect(filtered.body.items[0]).toMatchObject({ action: money, count: 3 });

    const bySubject = await request(ctx.http()).get('/v1/admin/audit-events/counts?subjectId=00000000-0000-4000-8000-0000000000a1').set(admin());
    expect(bySubject.status).toBe(200);
    expect(bySubject.body.total).toBe(1);
  });

  it('is refused to anyone who is not platform staff', async () => {
    const res = await request(ctx.http()).get('/v1/admin/audit-events/counts').set({ Authorization: `Bearer ${seed.ownerToken}` });
    expect(res.status).toBe(403);
  });
});
