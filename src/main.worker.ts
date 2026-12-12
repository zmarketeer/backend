import './env.js';
import 'reflect-metadata';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { loadConfig } from './config.js';
import * as schema from './db/schema/index.js';
import { expireInvitations, runMetricsSnapshot, sweepNoShows } from './worker/handlers.js';
import { SettingsService } from './modules/platform/settings.service.js';

export const QUEUES = {
  metricsSnapshot: 'metrics-snapshot',
  invitationExpiry: 'invitation-expiry',
  noShowSweep: 'no-show-sweep',
  // The platform read: every account that has a grant, once a day. Named apart from the metric snapshot
  // above, which is the platform's own counters and has nothing to do with a platform's numbers.
  socialSweep: 'social-sweep',
} as const;

async function main() {
  const cfg = loadConfig();
  const connection = new Redis(cfg.REDIS_URL, { maxRetriesPerRequest: null });
  const db = drizzle(new Pool({ connectionString: cfg.DATABASE_URL, max: cfg.DATABASE_POOL_MAX }), { schema }) as any;

  const workers = [
    new Worker(QUEUES.metricsSnapshot, async () => runMetricsSnapshot(db), { connection }),
    new Worker(QUEUES.invitationExpiry, async () => expireInvitations(db), { connection }),
    // The grace period is read at the moment of each sweep, so a change applies to the next hour.
    new Worker(
      QUEUES.noShowSweep,
      async () => sweepNoShows(db, new Date(), (await new SettingsService(db).get('visits')).noShowGraceHours),
      { connection },
    ),
  ];

  for (const [name, every] of [
    [QUEUES.metricsSnapshot, 6 * 3600_000],
    [QUEUES.invitationExpiry, 3600_000],
    // Hourly, because the state changes at the branch's midnight and an hour of lateness in the
    // report is a booking the brand still believes in.
    [QUEUES.noShowSweep, 3600_000],
    // Daily: a platform's numbers move by the day, and a read every hour would be traffic nobody reads.
    [QUEUES.socialSweep, 24 * 3600_000],
  ] as const) {
    const queue = new Queue(name, { connection });
    await queue.upsertJobScheduler(name, { every }, { name, opts: { removeOnComplete: 100 } });
    await queue.close();
  }

  console.log(`worker started: ${workers.length} queues`);
  const stop = async () => {
    await Promise.all(workers.map((w) => w.close()));
    connection.disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
