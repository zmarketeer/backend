import { describe, expect, it, vi } from 'vitest';
import { queuePlan, startQueues } from '../src/worker/queue-plan.js';

const handlers = {
  metricsSnapshot: vi.fn(async () => 'metrics'),
  invitationExpiry: vi.fn(async () => 'invitations'),
  noShowSweep: vi.fn(async () => 'no-shows'),
};

describe('scheduled worker queues', () => {
  it('registers a working consumer before scheduling every queue, including social when enabled', async () => {
    const socialSweep = vi.fn(async () => 'social');
    const consumers = new Map<string, () => Promise<unknown>>();
    const plan = queuePlan({ ...handlers, socialSweep });
    const schedule = vi.fn(async (name: string) => {
      expect(consumers.has(name), `${name} has no consumer`).toBe(true);
    });
    await startQueues(plan, (name, run) => consumers.set(name, run), schedule);
    expect([...consumers.keys()]).toEqual(['metrics-snapshot', 'invitation-expiry', 'no-show-sweep', 'social-sweep']);
    expect(schedule.mock.calls.map(([name]) => name)).toEqual([...consumers.keys()]);
    expect(await consumers.get('social-sweep')?.()).toBe('social');
    expect(socialSweep).toHaveBeenCalledTimes(1);
  });

  it('does not register or schedule social collection without explicit enablement', async () => {
    const register = vi.fn();
    const schedule = vi.fn();
    await startQueues(queuePlan(handlers), register, schedule);
    expect(register).toHaveBeenCalledTimes(3);
    expect(schedule).toHaveBeenCalledTimes(3);
    expect(schedule).not.toHaveBeenCalledWith('social-sweep', expect.anything());
  });

  it('refuses a missing consumer before scheduling anything', async () => {
    const plan = queuePlan(handlers);
    Reflect.deleteProperty(plan[2]!, 'run');
    const register = vi.fn();
    const schedule = vi.fn();
    await expect(startQueues(plan, register, schedule)).rejects.toThrow('Invalid consumer for no-show-sweep');
    expect(register).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
  });
});
