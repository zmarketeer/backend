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
import { ScrapingPoolsService } from './modules/social/scraping-pools.service.js';
import { AdapterOrchestrator } from './modules/social/orchestrator.js';
import { PlatformRegistry } from './modules/social/registry.js';
import { ScraperClient } from './modules/social/scraper.client.js';
import { createAdapters } from './modules/social/social.module.js';
import { WhatsAppSessionService } from './modules/whatsapp/whatsapp-session.service.js';
import { WhatsAppSocket, whatsappSocketEnabled, type WhatsAppSocketLike } from './modules/whatsapp/whatsapp-socket.js';
import { WhatsAppOutbox } from './modules/whatsapp/whatsapp-outbox.js';
import { SocialSpendService } from './modules/social/spend.service.js';
import { SocialSweepService } from './modules/social/sweep.service.js';

/**
 * The Baileys socket, built here so the worker's own module graph stays free of the library.
 *
 * A dynamic import means a deployment that never enables WhatsApp never loads it, and the lock pool is a
 * connection of its own: the lock lives exactly as long as that connection does, which is the socket.
 */
async function startWhatsAppSocket(databaseUrl: string, db: any): Promise<WhatsAppSocket | null> {
  const [{ makeWASocket }, qrcode] = await Promise.all([import('@whiskeysockets/baileys'), import('qrcode')]);
  const QRCode = qrcode.default ?? (qrcode as unknown as { toDataURL: (payload: string) => Promise<string> });
  const socket = new WhatsAppSocket({
    pool: new Pool({ connectionString: databaseUrl, max: 1 }),
    sessions: new WhatsAppSessionService(db),
    // The api writes a row here when a code has to go out; this process is the only one that can send it.
    outbox: new WhatsAppOutbox(db),
    connect: (auth) => makeWASocket({ auth, printQRInTerminal: false }) as unknown as WhatsAppSocketLike,
    qrToDataUrl: (payload) => QRCode.toDataURL(payload),
  });
  const owned = await socket.start();
  if (!owned) return null;
  return socket;
}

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
    const pools = new ScrapingPoolsService(db, pool);
    const registry = new PlatformRegistry(createAdapters(new ScraperClient(pools)));
    return new SocialSweepService(
      db,
      new AccountCollectorService(new AdapterOrchestrator(registry), registry),
      new SocialSpendService(db, pools),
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

  // The WhatsApp socket is off until somebody deliberately pairs a number. When it is on, exactly one
  // process owns the link: the socket takes a Postgres advisory lock on a connection of its own, so a
  // second replica that starts with the same flag simply stands down instead of fighting for the account.
  const whatsapp = whatsappSocketEnabled() ? await startWhatsAppSocket(cfg.DATABASE_URL, db) : null;

  console.log(`worker started: ${workers.length} queues${whatsapp ? ', whatsapp socket owned' : ''}`);
  const stop = async () => {
    // The socket goes first: it has a lock to give back and a link to close politely before the process
    // exits, and a connection dropped mid-close is what leaves the console showing a link that is gone.
    await whatsapp?.stop().catch(() => undefined);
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
