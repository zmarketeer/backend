import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { recordAudit } from '../src/modules/platform/audit.service.js';
import { WORKER_SCHEDULES, queuePlan } from '../src/worker/queue-plan.js';
import { recordWorkerRun } from '../src/worker/run-log.js';

/**
 * The workers the console draws come from the plan the worker builds, and say only what is recorded.
 *
 * The API never starts a consumer, so the read cannot ask a queue anything: it describes the deployment from
 * `WORKER_SCHEDULES`, which is the same table `queuePlan` builds its consumers from. A queue added there appears
 * here in the same deploy; a queue removed stops being drawn. The alternative - a second list in the console - is
 * how a screen starts describing a platform that does not exist.
 *
 * `lastRunAt` is where a screen would be tempted to invent: nothing records "the worker ran". Each row names the
 * trace its time came from, and a job that leaves no trace says NOT_RECORDED rather than borrowing a neighbour's.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof seededContext>>;

const admin = () => ({ Authorization: `Bearer ${seed.adminToken}` });

beforeAll(async () => {
  ctx = await createTestApp();
  seed = await seededContext(ctx, 4);
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

describe('the workers read', () => {
  it('answers every queue the worker plan schedules, and nothing the plan does not', async () => {
    const res = await request(ctx.http()).get('/v1/admin/workers').set(admin());
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    const ids = (res.body.items as { id: string }[]).map((row) => row.id).sort();
    expect(ids).toEqual(WORKER_SCHEDULES.map((row) => row.name).sort());
    // The plan and the read cannot drift: a queue with a consumer in the plan is a row here.
    const planned = queuePlan({
      profileSync: async () => ({}),
      coverageSync: async () => ({}),
      mediaArchive: async () => ({}),
      invitationExpiry: async () => ({}),
      noShowSweep: async () => ({}),
      socialSweep: async () => ({}),
    }).map((entry) => entry.name);
    expect(ids).toEqual(planned.sort());
  });

  it('says which switch a queue starts under, so a worker nobody started is not drawn as missing', async () => {
    const res = await request(ctx.http()).get('/v1/admin/workers').set(admin());
    const rows = res.body.items as { id: string; everyMs: number; conditionalOn: string | null; state: string }[];
    const social = rows.find((row) => row.id === 'social-sweep');
    expect(social).toMatchObject({ conditionalOn: 'SOCIAL_SWEEP_ENABLED', everyMs: 86_400_000, state: 'SCHEDULED' });
    expect(rows.find((row) => row.id === 'invitation-expiry')!.conditionalOn).toBeNull();
  });

  it('dates a worker from its own trace, and says NOT_RECORDED where there is none', async () => {
    await recordAudit(ctx.db, {
      scope: 'PLATFORM',
      actorKind: 'SYSTEM',
      action: 'INVITATION_EXPIRED',
      subjectKind: 'INVITATION',
      subjectId: '00000000-0000-4000-8000-0000000000e1',
      metadata: {},
    });
    const res = await request(ctx.http()).get('/v1/admin/workers').set(admin());
    const rows = res.body.items as { id: string; lastRunAt: string | null; lastRunSource: string }[];
    const expiry = rows.find((row) => row.id === 'invitation-expiry')!;
    expect(expiry.lastRunSource).toBe('AUDIT_INVITATION_EXPIRED');
    expect(expiry.lastRunAt).toBeTruthy();
    const noShow = rows.find((row) => row.id === 'no-show-sweep')!;
    expect(noShow).toMatchObject({ lastRunAt: null, lastRunSource: 'NOT_RECORDED' });
  });

  it('is refused to anyone who is not platform staff', async () => {
    const res = await request(ctx.http()).get('/v1/admin/workers').set({ Authorization: `Bearer ${seed.ownerToken}` });
    expect(res.status).toBe(403);
  });
});

describe('a run row beats a trace of what the run did', () => {
  it('dates a worker from its own row, including a run that found nothing to do', async () => {
    const at = new Date('2027-01-01T04:30:00.000Z');
    await recordWorkerRun(ctx.db, 'media-archive', async () => ({ due: 0, archived: 0 }), () => at);
    const res = await request(ctx.http()).get('/v1/admin/workers').set(admin());
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    const row = (res.body.items as { id: string; lastRunAt: string | null; lastRunSource: string }[]).find(
      (item) => item.id === 'media-archive',
    );
    expect(row).toMatchObject({ lastRunSource: 'WORKER_RUN' });
    expect(new Date(row!.lastRunAt!).toISOString()).toBe(at.toISOString());
  });

  it('still says NOT_RECORDED for a worker that has never written a row', async () => {
    const res = await request(ctx.http()).get('/v1/admin/workers').set(admin());
    const row = (res.body.items as { id: string; lastRunAt: string | null; lastRunSource: string }[]).find(
      (item) => item.id === 'no-show-sweep',
    );
    expect(row).toMatchObject({ lastRunAt: null, lastRunSource: 'NOT_RECORDED' });
  });
});
