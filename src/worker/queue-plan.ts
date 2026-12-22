export type QueuePlanEntry = {
  name: string;
  /** The one id this queue's schedule is registered under, derived from its name and nothing else. */
  jobId: string;
  every: number;
  run: () => Promise<unknown>;
};

/**
 * The id a queue's schedule is registered under (WORK.md item 23).
 *
 * Derived from the queue's name and nothing else, so every replica that starts the same plan registers
 * the same schedule and BullMQ upserts it rather than adding a second one. A random or per-boot id would
 * give a deployment as many schedules as it has had restarts, and each of them would pull the same work.
 */
export function schedulerIdFor(queue: string): string {
  return queue;
}

type QueueHandlers = {
  profileSync: QueuePlanEntry['run'];
  coverageSync: QueuePlanEntry['run'];
  // Required, not optional: a queue added to WORKER_SCHEDULES must make every caller of this function say what it
  // runs. An optional handler is how a plan gets built with a queue missing - the test that compares the plan to the
  // console's read passed a handler set that had no `media-archive` in it, and the console was right while the plan
  // it was compared against was not.
  mediaArchive: QueuePlanEntry['run'];
  invitationExpiry: QueuePlanEntry['run'];
  noShowSweep: QueuePlanEntry['run'];
  socialSweep?: QueuePlanEntry['run'];
};

/**
 * The queues this deployment schedules, with no handler attached.
 *
 * It is separate from `queuePlan` for one reason: the console draws the workers from the API process, which
 * never runs a consumer, and a screen that described the workers from a second list would be a second answer to
 * "what runs here". The plan below is built from this table, so a queue added here appears on the screen in the
 * same deploy that starts it.
 */
export const WORKER_SCHEDULES: { name: string; every: number; conditionalOn?: string }[] = [
  // WORK.md item 18's queue. It replaced `metrics-snapshot`, whose handler copied the last reading forward with a
  // drift it invented; a queue whose name promised a snapshot and whose work was a made-up number.
  { name: 'profile-sync', every: 6 * 3600_000 },
  // Item 19. Hourly, because the tightest band of the taper is four hours: a finer schedule would find nothing
  // due and a coarser one would miss the first day, where a post's numbers move most.
  { name: 'coverage-sync', every: 3600_000 },
  // Item 20. Hourly for the same reason, and its own queue rather than part of the counters read: a media host that
  // is down must not stop the numbers being written (item 24), so the two cannot share a handler or a run.
  { name: 'media-archive', every: 3600_000 },
  { name: 'invitation-expiry', every: 3600_000 },
  { name: 'no-show-sweep', every: 3600_000 },
  // Only started when the environment variable is set, and the console has to say that rather than draw a worker
  // as running on a deployment that never registered it.
  { name: 'social-sweep', every: 24 * 3600_000, conditionalOn: 'SOCIAL_SWEEP_ENABLED' },
];

/** A scheduled queue and its consumer come from the same entry. */
export function queuePlan(handlers: QueueHandlers): QueuePlanEntry[] {
  const runs: Record<string, QueuePlanEntry['run'] | undefined> = {
    'profile-sync': handlers.profileSync,
    'coverage-sync': handlers.coverageSync,
    'media-archive': handlers.mediaArchive,
    'invitation-expiry': handlers.invitationExpiry,
    'no-show-sweep': handlers.noShowSweep,
    'social-sweep': handlers.socialSweep,
  };
  return WORKER_SCHEDULES.flatMap(({ name, every }) => {
    const run = runs[name];
    return run ? [{ name, jobId: schedulerIdFor(name), every, run }] : [];
  });
}

export async function startQueues<Consumer>(
  plan: readonly QueuePlanEntry[],
  register: (name: string, run: QueuePlanEntry['run']) => Consumer,
  schedule: (name: string, jobId: string, every: number) => Promise<void>,
): Promise<Consumer[]> {
  const names = new Set<string>();
  for (const { name, run } of plan) {
    if (names.has(name) || typeof run !== 'function') throw new Error(`Invalid consumer for ${name}`);
    names.add(name);
  }
  const consumers = plan.map(({ name, run }) => register(name, run));
  for (const { name, jobId, every } of plan) await schedule(name, jobId, every);
  return consumers;
}
