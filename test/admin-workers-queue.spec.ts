import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, seededContext, type TestCtx } from './helpers.js';
import { WORKER_SCHEDULES } from '../src/worker/queue-plan.js';
import { WorkerQueuesService, type QueueCounts, type WorkerQueueClient, type WorkerRun } from '../src/modules/platform/worker-queues.service.js';

/**
 * What the workers screen reads about the queues themselves.
 *
 * The registry (which queues this deployment starts) comes from `WORKER_SCHEDULES` and is proved in
 * admin-workers-read.spec.ts. This file proves the other half: the counts, the success rate, the recent runs, and
 * the two actions - and, above all, that a queue nobody could read is reported as unread rather than as empty.
 *
 * The queue client is replaced here because the test environment runs no Redis. The fake is also the only way to
 * prove the arithmetic: a real queue would have to be filled first, and a test that fills one proves the fill.
 */
const counts = (over: Partial<QueueCounts> = {}): QueueCounts => ({
  waiting: 0,
  active: 0,
  delayed: 0,
  completed: 0,
  failed: 0,
  paused: false,
  ...over,
});

const run = (over: Partial<WorkerRun> = {}): WorkerRun => ({
  jobId: '1',
  status: 'COMPLETED',
  startedAt: '2026-12-27T01:00:00.000Z',
  finishedAt: '2026-12-27T01:00:05.000Z',
  durationMs: 5000,
  summary: { read: 3 },
  failure: null,
  attempts: 1,
  ...over,
});

class FakeClient implements WorkerQueueClient {
  readonly calls: string[] = [];
  countsResult: QueueCounts | Error = counts();
  runsResult: WorkerRun[] | Error = [run()];
  failMutations = false;

  async counts(name: string): Promise<QueueCounts> {
    this.calls.push(`counts:${name}`);
    if (this.countsResult instanceof Error) throw this.countsResult;
    return this.countsResult;
  }

  async runs(name: string, limit: number): Promise<WorkerRun[]> {
    this.calls.push(`runs:${name}:${limit}`);
    if (this.runsResult instanceof Error) throw this.runsResult;
    return this.runsResult;
  }

  async setPaused(name: string, paused: boolean): Promise<void> {
    this.calls.push(`paused:${name}:${paused}`);
    if (this.failMutations) throw new Error('redis is down');
  }

  async enqueue(name: string): Promise<string> {
    this.calls.push(`enqueue:${name}`);
    if (this.failMutations) throw new Error('redis is down');
    return '42';
  }
}

describe('the queue read behind the workers screen', () => {
  it('reports what the queue holds and the share of finished runs that succeeded', async () => {
    const client = new FakeClient();
    client.countsResult = counts({ waiting: 2, active: 1, delayed: 3, completed: 9, failed: 3 });
    const service = new WorkerQueuesService(client);
    const read = await service.counts('profile-sync');
    expect(read.counts).toEqual(counts({ waiting: 2, active: 1, delayed: 3, completed: 9, failed: 3 }));
    expect(read.successRate).toEqual({ completed: 9, failed: 3, rate: 0.75 });
  });

  it('leaves the success rate null when nothing has finished, rather than calling it 0% or 100%', async () => {
    const service = new WorkerQueuesService(new FakeClient());
    const read = await service.counts('profile-sync');
    expect(read.counts?.completed).toBe(0);
    expect(read.successRate).toEqual({ completed: 0, failed: 0, rate: null });
  });

  it('says a queue could not be read instead of answering with zeros', async () => {
    const client = new FakeClient();
    client.countsResult = new Error('connect ECONNREFUSED');
    const service = new WorkerQueuesService(client);
    const read = await service.counts('profile-sync');
    expect(read.counts).toBeNull();
    expect(read.successRate).toBeNull();
  });

  it('keeps the pause flag the queue reports, because it is the one fact the plan cannot know', async () => {
    const client = new FakeClient();
    client.countsResult = counts({ paused: true });
    const read = await new WorkerQueuesService(client).counts('profile-sync');
    expect(read.counts?.paused).toBe(true);
  });

  it('returns a queue’s recent runs as the queue recorded them, and null when it could not be read', async () => {
    const client = new FakeClient();
    client.runsResult = [run({ jobId: '2' }), run({ jobId: '3', status: 'FAILED', failure: 'boom', summary: null })];
    const service = new WorkerQueuesService(client);
    expect((await service.runs('profile-sync', 5))?.map((row) => row.jobId)).toEqual(['2', '3']);
    expect(client.calls).toContain('runs:profile-sync:5');

    client.runsResult = new Error('connect ECONNREFUSED');
    expect(await service.runs('profile-sync', 5)).toBeNull();
  });

  it('refuses an id that is not a queue this deployment starts, before it touches anything', async () => {
    const client = new FakeClient();
    const service = new WorkerQueuesService(client);
    expect(() => service.assertKnown('not-a-queue')).toThrow(NotFoundException);
    await expect(service.runs('not-a-queue', 5)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.setPaused('not-a-queue', true)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.runNow('not-a-queue')).rejects.toBeInstanceOf(NotFoundException);
    expect(client.calls).toEqual([]);
  });

  it('pauses and runs the named queue, and refuses loudly when the queue cannot be reached', async () => {
    const client = new FakeClient();
    const service = new WorkerQueuesService(client);
    await expect(service.setPaused('profile-sync', true)).resolves.toEqual({ paused: true });
    await expect(service.runNow('profile-sync')).resolves.toEqual({ jobId: '42' });
    expect(client.calls).toEqual(['paused:profile-sync:true', 'enqueue:profile-sync']);

    client.failMutations = true;
    await expect(service.setPaused('profile-sync', false)).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(service.runNow('profile-sync')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});

describe('the workers routes', () => {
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

  it('answers every scheduled queue with a counts field that is null exactly when it could not be read', async () => {
    const res = await request(ctx.http()).get('/v1/admin/workers').set(admin());
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    const items = res.body.items as { id: string; counts: unknown; countsSource: string; successRate: unknown; state: string }[];
    expect(items.map((row) => row.id).sort()).toEqual(WORKER_SCHEDULES.map((row) => row.name).sort());
    for (const item of items) {
      // The invariant the screen depends on: unread is said, not drawn as zero.
      expect(item.counts === null).toBe(item.countsSource === 'UNREADABLE');
      expect(item.successRate === null).toBe(item.countsSource === 'UNREADABLE');
      expect(['SCHEDULED', 'PAUSED']).toContain(item.state);
    }
  });

  it('refuses a worker id the deployment does not schedule, on all three routes', async () => {
    const runs = await request(ctx.http()).get('/v1/admin/workers/not-a-queue/runs').set(admin());
    expect(runs.status).toBe(404);
    const pause = await request(ctx.http()).patch('/v1/admin/workers/not-a-queue').set(admin()).send({ paused: true });
    expect(pause.status).toBe(404);
    const now = await request(ctx.http()).post('/v1/admin/workers/not-a-queue/run').set(admin());
    expect(now.status).toBe(404);
  });

  it('does not open the workers routes to anyone without a platform admin session', async () => {
    expect((await request(ctx.http()).get('/v1/admin/workers/profile-sync/runs')).status).toBe(401);
    expect((await request(ctx.http()).patch('/v1/admin/workers/profile-sync').send({ paused: true })).status).toBe(401);
    expect((await request(ctx.http()).post('/v1/admin/workers/profile-sync/run')).status).toBe(401);
    // A brand owner is not a platform admin: the workers page is the platform's own view of itself.
    const brand = await request(ctx.http()).get('/v1/admin/workers/profile-sync/runs').set({ Authorization: `Bearer ${seed.ownerToken}` });
    expect(brand.status).toBe(403);
  });

  it('names where the runs came from, and says in words that stdout is not stored here', async () => {
    const res = await request(ctx.http()).get('/v1/admin/workers/profile-sync/runs').set(admin());
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    expect(['QUEUE', 'UNREADABLE']).toContain(res.body.runsSource);
    if (res.body.runsSource === 'UNREADABLE') expect(res.body.runs).toBeNull();
    expect(String(res.body.logsNotStored)).toMatch(/السجلات/);
  });
});
