import 'reflect-metadata';
import { Worker } from 'bullmq';
import { Redis as IORedis } from 'ioredis';
import { loadConfig } from './config.js';

export const QUEUES = { metricsSnapshot: 'metrics-snapshot', invitationExpiry: 'invitation-expiry' } as const;

async function main() {
  const cfg = loadConfig();
  const connection = new IORedis(cfg.REDIS_URL, { maxRetriesPerRequest: null });
  const workers = [
    new Worker(QUEUES.metricsSnapshot, async (job) => ({ handled: job.id }), { connection }),
    new Worker(QUEUES.invitationExpiry, async (job) => ({ handled: job.id }), { connection }),
  ];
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
