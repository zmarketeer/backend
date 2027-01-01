import { Logger } from '@nestjs/common';
import * as schema from '../db/schema/index.js';

type Db = any;

/**
 * What a handler returned, reduced to something JSON can hold.
 *
 * A summary is counts and lists of what the run touched, so a round trip is enough. Anything that will not
 * survive one - a function, a circular reference - is dropped rather than stored as a string nobody can read
 * back, and a run with no summary is an empty object rather than null: the row exists to say the run happened,
 * and "it returned nothing" is that row with nothing in it.
 */
function jsonable(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object') {
    try {
      const round = JSON.parse(JSON.stringify(value));
      if (round && typeof round === 'object') return round as Record<string, unknown>;
    } catch {
      // Falls through to the empty summary: a run is not lost because its summary could not be serialised.
    }
  }
  return {};
}

/**
 * Run a scheduled handler and write the row that says it ran, whether or not it found anything to do.
 *
 * The console asks "did this run", and the answer used to be a guess from the side effects a handler left: a
 * sweep that found nothing to do was indistinguishable from a worker that never started. So every run leaves a
 * dated row here, including a run that returned zeros.
 *
 * Two rules the shape of this enforces:
 * - The row is written after the run, never before, so a row means the handler returned or threw - not that it
 *   was about to. A run that dies mid-way leaves its failure, and one killed with the process leaves nothing,
 *   which is the truth.
 * - A failed write of the row never turns a finished run into a failed one: the work is done either way, and a
 *   worker that retried its whole sweep because the log insert failed would do it twice.
 */
export async function recordWorkerRun(
  db: Db,
  worker: string,
  run: () => Promise<unknown>,
  now: () => Date = () => new Date(),
): Promise<unknown> {
  const startedAt = now();

  const write = async (ok: boolean, summary: unknown, error: string | null) => {
    try {
      await db.insert(schema.workerRunLog).values({
        worker,
        startedAt,
        finishedAt: now(),
        ok,
        summary: ok ? jsonable(summary) : {},
        error,
      });
    } catch (writeError) {
      new Logger('worker-run-log').warn(
        `${worker} ran but its row was not written: ${writeError instanceof Error ? writeError.message : String(writeError)}`,
      );
    }
  };

  try {
    const summary = await run();
    await write(true, summary, null);
    return summary;
  } catch (error) {
    await write(false, null, error instanceof Error ? error.message : String(error));
    throw error;
  }
}
