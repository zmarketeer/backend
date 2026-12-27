import { ConflictException, Inject, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { loadConfig } from '../../config.js';
import { WORKER_SCHEDULES } from '../../worker/queue-plan.js';

/**
 * What a queue holds right now, read from the queue itself.
 *
 * The console draws a card that said «لا تُقرأ» for queue depth, and this is the read behind it. It comes from
 * BullMQ's own keys in Redis rather than from a second table we would have to keep in step: the queue is the
 * thing that holds the jobs, so a count written anywhere else would be a copy that drifts.
 */
export type QueueCounts = {
  waiting: number;
  active: number;
  delayed: number;
  completed: number;
  failed: number;
  paused: boolean;
};

/**
 * One run of one worker, as the queue recorded it.
 *
 * BullMQ keeps the last hundred completed and the last hundred failed jobs per queue (`removeOnComplete` and
 * `removeOnFail` on the schedule), and each carries its own timings and the value its handler returned. That is
 * what a "last runs" block can honestly show. The process's own stdout is not here: it goes to the log drain and
 * the api has no way to read it back, so a route that promised logs would be promising something this build cannot
 * deliver - the card says so in its own words instead.
 */
export type WorkerRun = {
  jobId: string;
  status: 'COMPLETED' | 'FAILED';
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  /** The summary the handler returned: counts it read and wrote, which is the run's own account of itself. */
  summary: unknown;
  failure: string | null;
  attempts: number;
};

/** The seam a spec replaces, so the shape is proved without a Redis in the test environment. */
export type WorkerQueueClient = {
  counts(name: string): Promise<QueueCounts>;
  runs(name: string, limit: number): Promise<WorkerRun[]>;
  setPaused(name: string, paused: boolean): Promise<void>;
  enqueue(name: string): Promise<string>;
};

/**
 * The real client: one short-lived Redis connection and one Queue per call.
 *
 * Short-lived on purpose. The api process never consumes a queue, and a connection held open for the life of the
 * process is a connection a restart has to clean up and a failure that surfaces somewhere else. Each call opens,
 * reads, closes - a console page reads six queues, which is six cheap round trips on localhost.
 */
class BullQueueClient implements WorkerQueueClient {
  constructor(private readonly url: string) {}

  private async withQueue<T>(name: string, work: (queue: Queue) => Promise<T>): Promise<T> {
    const connection = new Redis(this.url, {
      // Fail fast and loud: a page that hangs for thirty seconds because Redis is down is worse than a card
      // that says it could not be read.
      maxRetriesPerRequest: 1,
      connectTimeout: 2000,
      lazyConnect: true,
      // One attempt, then give up: the caller turns the failure into "could not be read", and a retry loop would
      // both delay that answer and fill the log with the same refusal.
      retryStrategy: () => null,
    });
    // ioredis emits 'error' on a refused connection, and an EventEmitter with no listener on that event throws.
    // The failure is already handled by the caller's catch; this listener exists so the report of it is that catch
    // rather than an unhandled emitter.
    connection.on('error', () => undefined);
    const queue = new Queue(name, { connection });
    try {
      return await work(queue);
    } finally {
      // Closing a connection that never opened is what makes the library print its own "Connection is closed"
      // stack on every unread queue. A connection that did open is closed through the queue so BullMQ drops its
      // listeners; one that did not is simply disconnected.
      if (connection.status === 'ready') await queue.close().catch(() => undefined);
      else connection.disconnect();
    }
  }

  async counts(name: string): Promise<QueueCounts> {
    return this.withQueue(name, async (queue) => {
      const [counts, paused] = await Promise.all([
        queue.getJobCounts('waiting', 'active', 'delayed', 'completed', 'failed'),
        queue.isPaused(),
      ]);
      return {
        waiting: counts.waiting ?? 0,
        active: counts.active ?? 0,
        delayed: counts.delayed ?? 0,
        completed: counts.completed ?? 0,
        failed: counts.failed ?? 0,
        paused,
      };
    });
  }

  async runs(name: string, limit: number): Promise<WorkerRun[]> {
    return this.withQueue(name, async (queue) => {
      const [completed, failed] = await Promise.all([queue.getCompleted(0, limit - 1), queue.getFailed(0, limit - 1)]);
      return [...completed.map((job) => toRun(job, 'COMPLETED')), ...failed.map((job) => toRun(job, 'FAILED'))]
        .sort((a, b) => (b.finishedAt ?? '').localeCompare(a.finishedAt ?? ''))
        .slice(0, limit);
    });
  }

  async setPaused(name: string, paused: boolean): Promise<void> {
    await this.withQueue(name, async (queue) => {
      if (paused) await queue.pause();
      else await queue.resume();
    });
  }

  async enqueue(name: string): Promise<string> {
    return this.withQueue(name, async (queue) => {
      // The same removals the schedule uses: a run started from the console keeps its record in the same place
      // and for as long as a scheduled one, so the "last runs" block cannot tell them apart by disappearing.
      const job = await queue.add(name, {}, { removeOnComplete: 100, removeOnFail: 100 });
      return String(job.id);
    });
  }
}

function toRun(job: { id?: string; processedOn?: number; finishedOn?: number; returnvalue?: unknown; failedReason?: string; attemptsMade?: number }, status: 'COMPLETED' | 'FAILED'): WorkerRun {
  const started = job.processedOn ? new Date(job.processedOn) : null;
  const finished = job.finishedOn ? new Date(job.finishedOn) : null;
  return {
    jobId: String(job.id ?? ''),
    status,
    startedAt: started ? started.toISOString() : null,
    finishedAt: finished ? finished.toISOString() : null,
    durationMs: started && finished ? finished.getTime() - started.getTime() : null,
    summary: job.returnvalue ?? null,
    failure: status === 'FAILED' ? (job.failedReason ?? null) : null,
    attempts: job.attemptsMade ?? 0,
  };
}

/**
 * How many finished runs the success rate is computed over.
 *
 * The same number the schedule retains completed jobs for, so the window is the population Redis actually holds
 * rather than a slice of it: a rate over fifty runs out of a hundred retained would be a number about a sample
 * nobody chose.
 */
export const RATE_WINDOW = 100;

/** The token a spec overrides to prove the shape without a Redis, which the test environment does not run. */
export const WORKER_QUEUE_CLIENT = 'WORKER_QUEUE_CLIENT';

@Injectable()
export class WorkerQueuesService {
  private readonly log = new Logger('admin-workers');
  private readonly client: WorkerQueueClient;

  constructor(@Optional() @Inject(WORKER_QUEUE_CLIENT) client?: WorkerQueueClient) {
    this.client = client ?? new BullQueueClient(loadConfig().REDIS_URL);
  }

  /** The queues this deployment schedules, from the one table the worker itself starts from. */
  names(): string[] {
    return WORKER_SCHEDULES.map((worker) => worker.name);
  }

  /** Refuses an id that is not a queue this deployment starts, before anything touches Redis. */
  assertKnown(id: string): void {
    if (!this.names().includes(id)) throw new NotFoundException('workers.unknown');
  }

  /**
   * Counts and a success rate for one queue, or nulls when the queue cannot be read.
   *
   * The failure is swallowed on purpose and named in the answer instead: the workers page has six rows, and a
   * Redis that is down must not take the whole screen with it. `countsSource` says which happened, so a screen
   * draws «لا تُقرأ» rather than a row of zeros - a zero is a reading, and pretending to have read it is the
   * thing this card was written to stop.
   */
  async counts(name: string): Promise<QueueCounts | null> {
    try {
      return await this.client.counts(name);
    } catch (error) {
      this.log.warn(`queue ${name} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /**
   * The share of the last few finished runs that succeeded, over ONE population.
   *
   * The counts cannot answer this. The schedule keeps the last hundred completed jobs and (until this change)
   * every failed one forever, so `completed / (completed + failed)` is a capped numerator over an uncapped
   * denominator: a queue that failed for a week and then succeeded a hundred and fifty times reports a hundred
   * over a hundred and forty, and it can never climb back to its real recent rate. A rate that cannot recover
   * from a bad week is worse than no rate, because a person reads it instead of looking at the queue.
   *
   * So the rate is computed from the same window it names: the most recent finished runs, successes and
   * failures merged and ordered by when they finished, and `window` says how many that was. Null when nothing
   * has finished - a percentage over no runs is a number invented from nothing.
   */
  async recentRate(name: string): Promise<{ completed: number; failed: number; rate: number | null; window: number; cap: number } | null> {
    let runs: WorkerRun[] | null;
    try {
      runs = await this.client.runs(name, RATE_WINDOW);
    } catch (error) {
      this.log.warn(`the rate for ${name} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    if (!runs) return null;
    const completed = runs.filter((run) => run.status === 'COMPLETED').length;
    const failed = runs.length - completed;
    return {
      completed,
      failed,
      rate: runs.length === 0 ? null : completed / runs.length,
      window: runs.length,
      // The cap the window is computed over, so a screen can tell a queue with nineteen runs from a queue whose
      // population stopped at the retention limit: "the last 19" and "the last 100, which is the cap" are two
      // different sentences, and only the number beside the window makes them distinguishable.
      cap: RATE_WINDOW,
    };
  }

  /**
   * The recent runs of one queue, or null when the queue could not be read.
   *
   * Null again rather than an empty list: an empty list on this screen means "this worker has not run", and a
   * reader is entitled to that sentence being true. When Redis refuses, the answer says it could not be read.
   */
  async runs(id: string, limit: number): Promise<WorkerRun[] | null> {
    this.assertKnown(id);
    try {
      return await this.client.runs(id, limit);
    } catch (error) {
      this.log.warn(`runs for ${id} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  async setPaused(id: string, paused: boolean): Promise<{ paused: boolean }> {
    this.assertKnown(id);
    await this.mutate(() => this.client.setPaused(id, paused), paused ? 'workers.pause_refused' : 'workers.resume_refused');
    return { paused };
  }

  /**
   * Who paused, resumed or ran a worker, as a log line rather than an audit row.
   *
   * The audit table subjects every row to a uuid - a campaign, a settlement, a person - and a queue has no such
   * id. Writing one there would mean inventing a uuid to point at, which is the kind of record that later reads as
   * a fact. The action is not lost: the pause is visible in the queue's own `paused` flag on the workers read, and
   * this line carries who did it, with the service name the logger puts on every line.
   */
  note(action: 'WORKER_PAUSED' | 'WORKER_RESUMED' | 'WORKER_RUN_REQUESTED', worker: string, actorUserId: string | null): void {
    this.log.log({ event: action, worker, actorUserId });
  }

  /**
   * Ask one queue to run now - and refuse when the queue is paused.
   *
   * BullMQ accepts an add on a paused queue and leaves the job waiting until something resumes it, so without
   * this check the route answers 200 with a job id and nothing runs: the caller believes the sweep happened. The
   * pause route already refuses to report success when it could not reach the queue; a run that will not run is
   * the same lie in the other direction, so it is a refusal and nothing is enqueued.
   */
  async runNow(id: string): Promise<{ jobId: string }> {
    this.assertKnown(id);
    const counts = await this.mutate(() => this.client.counts(id), 'workers.run_refused');
    if (counts.paused) throw new ConflictException('workers.paused');
    const jobId = await this.mutate(() => this.client.enqueue(id), 'workers.run_refused');
    return { jobId };
  }

  /**
   * A mutation that could not reach the queue is a failed request, not a quiet one.
   *
   * The read path degrades because a card can say it could not be read; a button cannot. An admin who pressed
   * pause and got a 200 while the queue kept running would believe the sweep had stopped.
   */
  private async mutate<T>(work: () => Promise<T>, code: string): Promise<T> {
    try {
      return await work();
    } catch (error) {
      this.log.warn(`${code}: ${error instanceof Error ? error.message : String(error)}`);
      throw new ServiceUnavailableException(code);
    }
  }
}
