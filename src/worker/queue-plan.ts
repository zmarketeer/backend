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

/** A scheduled queue and its consumer come from the same entry. */
export function queuePlan(handlers: QueueHandlers): QueuePlanEntry[] {
  return [
    { name: 'metrics-snapshot', every: 6 * 3600_000, run: handlers.metricsSnapshot },
    { name: 'invitation-expiry', every: 3600_000, run: handlers.invitationExpiry },
    { name: 'no-show-sweep', every: 3600_000, run: handlers.noShowSweep },
    ...(handlers.socialSweep ? [{ name: 'social-sweep', every: 24 * 3600_000, run: handlers.socialSweep }] : []),
  ];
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
