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

import { queuePlan, startQueues } from './worker/queue-plan.js';
import { AccountCollectorService } from './modules/social/account-collector.service.js';
import { ScrapingKeyPool } from './modules/social/key-pool.js';
import { AdapterOrchestrator } from './modules/social/orchestrator.js';
import { PlatformRegistry } from './modules/social/registry.js';
import { ScraperClient } from './modules/social/scraper.client.js';
import { createAdapters } from './modules/social/social.module.js';
import { SocialSpendService } from './modules/social/spend.service.js';
import { SocialSweepService } from './modules/social/sweep.service.js';

async function main() {
  const cfg = loadConfig();
  const connection = new Redis(cfg.REDIS_URL, { maxRetriesPerRequest: null });
  const db = drizzle(new Pool({ connectionString: cfg.DATABASE_URL, max: cfg.DATABASE_POOL_MAX }), { schema }) as any;

  // Keep the queue and its consumer off until a bounded rollout has been approved and verified.
  const socialSweep = process.env.SOCIAL_SWEEP_ENABLED === 'true' ? () => {
    // One key pool for the deployment: the client spends keys from it and the spend service reads the
    // billed month through the same pool, so a call and the ceiling it is charged against cannot end
    // up on two different accounts.
    const pool = new ScrapingKeyPool(db);
    const registry = new PlatformRegistry(createAdapters(new ScraperClient(pool)));
    return new SocialSweepService(
      db,
      new AccountCollectorService(new AdapterOrchestrator(registry), registry),
      new SocialSpendService(db, pool),
    ).run();
  } : undefined;
  const plan = queuePlan({
    metricsSnapshot: () => runMetricsSnapshot(db),
    invitationExpiry: () => expireInvitations(db),
    noShowSweep: async () => sweepNoShows(db, new Date(), (await new SettingsService(db).get('visits')).noShowGraceHours),
    socialSweep,
  });
  const workers = await startQueues(plan, (name, run) => new Worker(name, run, { connection }), async (name, every) => {
    const queue = new Queue(name, { connection });
    try {
      await queue.upsertJobScheduler(name, { every }, { name, opts: { removeOnComplete: 100 } });
    } finally {
      await queue.close();
    }
  });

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
