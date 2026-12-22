export type QueuePlanEntry = {
  name: string;
  every: number;
  run: () => Promise<unknown>;
};

type QueueHandlers = {
  metricsSnapshot: QueuePlanEntry['run'];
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
  { name: 'metrics-snapshot', every: 6 * 3600_000 },
  { name: 'invitation-expiry', every: 3600_000 },
  { name: 'no-show-sweep', every: 3600_000 },
  // Only started when the environment variable is set, and the console has to say that rather than draw a worker
  // as running on a deployment that never registered it.
  { name: 'social-sweep', every: 24 * 3600_000, conditionalOn: 'SOCIAL_SWEEP_ENABLED' },
];

/** A scheduled queue and its consumer come from the same entry. */
export function queuePlan(handlers: QueueHandlers): QueuePlanEntry[] {
  const runs: Record<string, QueuePlanEntry['run'] | undefined> = {
    'metrics-snapshot': handlers.metricsSnapshot,
    'invitation-expiry': handlers.invitationExpiry,
    'no-show-sweep': handlers.noShowSweep,
    'social-sweep': handlers.socialSweep,
  };
  return WORKER_SCHEDULES.flatMap(({ name, every }) => {
    const run = runs[name];
    return run ? [{ name, every, run }] : [];
  });
}

export async function startQueues<Consumer>(
  plan: readonly QueuePlanEntry[],
  register: (name: string, run: QueuePlanEntry['run']) => Consumer,
  schedule: (name: string, every: number) => Promise<void>,
): Promise<Consumer[]> {
  const names = new Set<string>();
  for (const { name, run } of plan) {
    if (names.has(name) || typeof run !== 'function') throw new Error(`Invalid consumer for ${name}`);
    names.add(name);
  }
  const consumers = plan.map(({ name, run }) => register(name, run));
  for (const { name, every } of plan) await schedule(name, every);
  return consumers;
}
