import { describe, expect, it, vi } from 'vitest';
import { queuePlan, schedulerIdFor, startQueues } from '../src/worker/queue-plan.js';

const handlers = {
  profileSync: vi.fn(async () => 'profiles'),
  coverageSync: vi.fn(async () => 'coverages'),
  mediaArchive: vi.fn(async () => 'archive'),
  invitationExpiry: vi.fn(async () => 'invitations'),
  noShowSweep: vi.fn(async () => 'no-shows'),
};

describe('scheduled worker queues', () => {
  it('registers a working consumer before scheduling every queue, including social when enabled', async () => {
    const socialSweep = vi.fn(async () => 'social');
    const consumers = new Map<string, () => Promise<unknown>>();
    const plan = queuePlan({ ...handlers, socialSweep });
    const schedule = vi.fn(async (name: string, _jobId: string) => {
      expect(consumers.has(name), `${name} has no consumer`).toBe(true);
    });
    await startQueues(plan, (name, run) => consumers.set(name, run), schedule);
    expect([...consumers.keys()]).toEqual([
      'profile-sync',
      'coverage-sync',
      'media-archive',
      'invitation-expiry',
      'no-show-sweep',
      'social-sweep',
    ]);
    expect(schedule.mock.calls.map(([name]) => name)).toEqual([...consumers.keys()]);
    expect(await consumers.get('social-sweep')?.()).toBe('social');
    expect(socialSweep).toHaveBeenCalledTimes(1);
  });

  it('does not register or schedule social collection without explicit enablement', async () => {
    const register = vi.fn();
    const schedule = vi.fn();
    await startQueues(queuePlan(handlers), register, schedule);
    expect(register).toHaveBeenCalledTimes(5);
    expect(schedule).toHaveBeenCalledTimes(5);
    expect(schedule.mock.calls.map(([name]) => name)).not.toContain('social-sweep');
  });

  it('gives every queue one schedule id derived from its name, so a restart cannot add a second', async () => {
    // The same plan built twice is what two replicas booting look like, and a restarted process is the same
    // again: identical ids, so BullMQ upserts one schedule per queue instead of stacking one per boot.
    const first = queuePlan(handlers);
    const second = queuePlan(handlers);
    expect(first.map(({ name, jobId }) => [name, jobId])).toEqual(second.map(({ name, jobId }) => [name, jobId]));
    for (const { name, jobId } of first) expect(jobId).toBe(schedulerIdFor(name));
    expect(new Set(first.map((entry) => entry.jobId)).size).toBe(first.length);

    const scheduled: string[] = [];
    await startQueues(queuePlan(handlers), () => undefined, async (_name, jobId) => {
      scheduled.push(jobId);
    });
    expect(scheduled).toEqual(first.map((entry) => entry.jobId));
  });

  it('refuses a missing consumer before scheduling anything', async () => {
    const plan = queuePlan(handlers);
    // By name, not by position: the plan grows as queues are added, and a test that points at index 2 stops
    // testing the missing-consumer rule the day a queue lands in front of it.
    const noShow = plan.findIndex((entry) => entry.name === 'no-show-sweep');
    Reflect.deleteProperty(plan[noShow]!, 'run');
    const register = vi.fn();
    const schedule = vi.fn();
    await expect(startQueues(plan, register, schedule)).rejects.toThrow('Invalid consumer for no-show-sweep');
    expect(register).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
  });
});
