import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { desc } from 'drizzle-orm';
import { createTestApp, type TestCtx } from './helpers.js';
import { schema } from '../src/db/db.js';
import { recordWorkerRun } from '../src/worker/run-log.js';

/**
 * A scheduled run leaves a row that says it ran, whether or not it found anything to do.
 *
 * This is the record the console dates a worker from. Before it existed, a sweep that ran and found nothing to
 * do was indistinguishable from a worker that had never started: the screen could only infer a run from a side
 * effect, and a run with no side effect left nothing to infer from.
 */
let ctx: TestCtx;

beforeAll(async () => {
  ctx = await createTestApp();
}, 180_000);

afterAll(async () => {
  await ctx.close();
});

const rows = async () => ctx.db.select().from(schema.workerRunLog).orderBy(desc(schema.workerRunLog.startedAt));

describe('a scheduled run records itself', () => {
  it('writes a dated row for a run that found nothing to do', async () => {
    const at = new Date('2027-01-01T03:00:00.000Z');
    await recordWorkerRun(ctx.db, 'coverage-sync', async () => ({ due: 0, read: 0, written: 0 }), () => at);
    const [row] = await rows();
    expect(row).toMatchObject({ worker: 'coverage-sync', ok: true, error: null, summary: { due: 0, read: 0, written: 0 } });
    expect(row!.startedAt.toISOString()).toBe(at.toISOString());
    expect(row!.finishedAt.toISOString()).toBe(at.toISOString());
  });

  it('records a run whose handler returned nothing as a run with an empty summary, not as no run', async () => {
    await recordWorkerRun(ctx.db, 'no-show-sweep', async () => undefined);
    const [row] = await rows();
    expect(row).toMatchObject({ worker: 'no-show-sweep', ok: true, error: null, summary: {} });
  });

  it('records why a failed run failed, and rethrows the same error', async () => {
    const boom = new Error('the provider answered 429');
    await expect(recordWorkerRun(ctx.db, 'profile-sync', async () => { throw boom; })).rejects.toBe(boom);
    const [row] = await rows();
    expect(row).toMatchObject({ worker: 'profile-sync', ok: false, error: 'the provider answered 429', summary: {} });
  });

  it('keeps one row per run, so the history is the history and not the last run', async () => {
    const before = (await rows()).length;
    await recordWorkerRun(ctx.db, 'invitation-expiry', async () => ({ expired: 1 }));
    await recordWorkerRun(ctx.db, 'invitation-expiry', async () => ({ expired: 0 }));
    const after = await rows();
    expect(after.length).toBe(before + 2);
    expect(after.filter((row) => row.worker === 'invitation-expiry').length).toBe(2);
  });
});
