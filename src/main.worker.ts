import './env.js';
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { loadConfig } from './config.js';
import { JsonLogger, serviceName } from './common/json-logger.js';
import * as schema from './db/schema/index.js';
import { expireInvitations, archiveCoverageMedia, sweepNoShows, syncCoverageMetrics, syncProfiles } from './worker/handlers.js';
import { SettingsService } from './modules/platform/settings.service.js';
import { StorageService } from './modules/storage/storage.service.js';

import { queuePlan, startQueues } from './worker/queue-plan.js';
import { recordWorkerRun } from './worker/run-log.js';
import { createRealSocialProviders } from './modules/social/providers/providers.js';
import { AccountCollectorService } from './modules/social/account-collector.service.js';
import { ScrapingKeyPool } from './modules/social/key-pool.js';
import { ScrapingPoolsService } from './modules/social/scraping-pools.service.js';
import { AdapterOrchestrator } from './modules/social/orchestrator.js';
import { PlatformRegistry } from './modules/social/registry.js';
import { ScraperClient } from './modules/social/scraper.client.js';
import { createAdapters } from './modules/social/social.module.js';
import { WhatsAppMessagesService } from './modules/whatsapp/whatsapp-messages.service.js';
import { WhatsAppOutboxService } from './modules/whatsapp/whatsapp-outbox.service.js';
import { WhatsAppSessionService } from './modules/whatsapp/whatsapp-session.service.js';
import { WhatsAppSocket, whatsappConnectOptions, whatsappSocketEnabled, type WhatsAppSocketLike } from './modules/whatsapp/whatsapp-socket.js';
import { SocialSpendService } from './modules/social/spend.service.js';
import { SocialSweepService } from './modules/social/sweep.service.js';
import { ProviderOrchestrator } from './modules/social/providers/provider-orchestrator.service.js';
import { ProviderRegistryService } from './modules/social/providers/provider-registry.service.js';
import { WHATSAPP_OTP_QUEUE, handleWhatsAppOtpJob } from './modules/whatsapp/whatsapp-otp-dispatch.service.js';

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
    messages: new WhatsAppMessagesService(db),
    outbox: new WhatsAppOutboxService(db),
    /**
     * Live messages only, and the missing options are the point.
     *
     * The library can also hand over a number's existing conversations, and we do not ask for them: no
     * `syncFullHistory`, and no listener for its history event. On a line that is still somebody's own number,
     * turning that on would pull their older conversations into this table in one go - a privacy decision about
     * the number, not a feature of the store - and it only happens while a number is being linked, so it would
     * need a re-link to take effect anyway. If the conversation list ever needs to start before the pairing
     * date, that is the change, and it belongs with the number, not here.
     */
    connect: (auth) => makeWASocket(whatsappConnectOptions(auth)) as unknown as WhatsAppSocketLike,
    qrToDataUrl: (payload) => QRCode.toDataURL(payload),
  });
  const owned = await socket.start();
  if (!owned) return null;
  return socket;
}

async function main() {
  // Before anything logs: the worker runs the same image as the api, so the lines have to say which one this is.
  Logger.overrideLogger(new JsonLogger(serviceName('zmarketeer-worker')));
  const cfg = loadConfig();
  const connection = new Redis(cfg.REDIS_URL, { maxRetriesPerRequest: null });
  const db = drizzle(new Pool({ connectionString: cfg.DATABASE_URL, max: cfg.DATABASE_POOL_MAX }), { schema }) as any;

  // Keep the queue and its consumer off until a bounded rollout has been approved and verified.
  const socialSweep = process.env.SOCIAL_SWEEP_ENABLED === 'true' ? async () => {
    // One key pool for the deployment: the client spends keys from it and the spend service reads the
    // billed month through the same pool, so a call and the ceiling it is charged against cannot end
    // up on two different accounts.
    const pool = new ScrapingKeyPool(db);
    const pools = new ScrapingPoolsService(db, pool);
    const registry = new PlatformRegistry(createAdapters(new ScraperClient(pools)));
    const summary = await new SocialSweepService(
      db,
      new AccountCollectorService(new AdapterOrchestrator(registry), registry),
      new SocialSpendService(db, pools),
    ).run();
    // The service logs the run in detail. This line is the queue's own record that the handler ran and
    // returned, which is what proves the summary is not dropped on the floor between them - the way a
    // sweep that could not read anything used to disappear without a trace.
    new Logger('social-sweep').log(
      `social sweep handler finished: ${summary.read} read, ${summary.written} written, ${summary.failed.length} failed`,
    );
    return summary;
  } : undefined;
  const plan = queuePlan({
    // The profile read goes through the orchestrator, so a provider registered once serves both this queue and the
    // facts collector (the reconciliation in #542). With no provider registered yet - the RapidAPI adapter is
    // blocked on Ahmed's account - every read refuses UNSUPPORTED and the handler reports the platform as
    // unconfigured rather than as a failure. Nothing is invented and nothing is written.
    profileSync: async () => {
      const registry = new ProviderRegistryService(createRealSocialProviders());
      const orchestrator = new ProviderOrchestrator(registry);
      const summary = await syncProfiles(db, (platform, handle) => orchestrator.profile(platform, handle));
      new Logger('profile-sync').log(
        `profile sync finished: ${summary.due} due, ${summary.read} read, ${summary.written} written, ${summary.skipped} skipped, ` +
          `${summary.unconfigured.length} platform(s) without a provider, ${summary.failed.length} failed`,
      );
      return summary;
    },
    // Item 19: the same registry, the same orchestrator, the same rule about how far down a chain to go. The
    // provider that answers a profile answers a post's counters through the other capability.
    coverageSync: async () => {
      const registry = new ProviderRegistryService(createRealSocialProviders());
      const orchestrator = new ProviderOrchestrator(registry);
      const summary = await syncCoverageMetrics(db, (platform, handle, postUrl) => orchestrator.coverageMetrics(platform, handle, postUrl));
      new Logger('coverage-sync').log(
        `coverage sync finished: ${summary.due} due, ${summary.read} read, ${summary.written} written, ${summary.skipped} not due, ` +
          `${summary.withoutLink} without a link, ${summary.withoutHandle} without an account, ${summary.failed.length} failed`,
      );
      return summary;
    },
    // Item 20: the archive, on its own queue. It reads what the post says through POST_CONTENT and copies the media
    // into our own bucket. With no provider carrying that capability yet every read refuses UNSUPPORTED and the
    // handler reports the platform as unconfigured, writing nothing - the same shape as the two sweeps above.
    mediaArchive: async () => {
      const registry = new ProviderRegistryService(createRealSocialProviders());
      const orchestrator = new ProviderOrchestrator(registry);
      const storage = new StorageService(new SettingsService(db));
      const summary = await archiveCoverageMedia(db, {
        read: (platform, handle, postUrl) => orchestrator.postContent(platform, handle, postUrl),
        fetchMedia: async (url) => {
          try {
            const response = await fetch(url, { redirect: 'follow' });
            if (!response.ok) return { error: `the media host answered ${response.status}` };
            const contentType = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
            const bytes = Buffer.from(await response.arrayBuffer());
            return { bytes, contentType };
          } catch (error) {
            return { error: error instanceof Error ? error.message : String(error) };
          }
        },
        writeMedia: (input) => storage.putArchivedCoverageMedia(input),
      });
      new Logger('media-archive').log(
        `media archive finished: ${summary.due} due, ${summary.read} read, ${summary.archived} archived, ` +
          `${summary.mediaStored} file(s) stored, ${summary.skipped} skipped, ${summary.waitingRetry} waiting a retry, ` +
          `${summary.withoutHandle} without an account, ${summary.deleted.length} deleted on the platform, ` +
          `${summary.unconfigured.length} platform(s) without a provider, ${summary.failed.length} failed`,
      );
      return summary;
    },
    invitationExpiry: () => expireInvitations(db),
    noShowSweep: async () => sweepNoShows(db, new Date(), (await new SettingsService(db).get('visits')).noShowGraceHours),
    socialSweep,
  });
  // The scheduler id is the queue's own, derived in queue-plan.ts from its name (WORK.md item 23): every
  // replica registers the same schedule and BullMQ upserts it, so a restart cannot leave a second one
  // behind pulling the same work.
  // Every scheduled run leaves a dated row in Postgres, whether or not it found anything to do (WORK.md item 41).
  // Wrapped here rather than inside each handler so the six cannot drift apart: a handler added to the plan is
  // tracked in the same deploy that starts it, and a handler that returns zeros is recorded as a run that
  // returned zeros instead of being invisible to a console that dates a worker from its side effects.
  const tracked = plan.map((entry) => ({ ...entry, run: () => recordWorkerRun(db, entry.name, entry.run) }));
  const workers = await startQueues(tracked, (name, run) => new Worker(name, run, { connection }), async (name, jobId, every) => {
    const queue = new Queue(name, { connection });
    try {
      await queue.upsertJobScheduler(jobId, { every }, {
      name,
      // Both finished sets are bounded. removeOnComplete was set and removeOnFail was not, so a queue that failed
      // for a week grew its failed set in Redis without limit - the kind of growth that ends with a full disk - and
      // the success rate divided a capped completed count by an uncapped failed one. The same number for both keeps
      // the window the rate reads equal to what Redis actually retains.
      opts: { removeOnComplete: 100, removeOnFail: 100 },
    });
    } finally {
      await queue.close();
    }
  });

  // The WhatsApp socket is off until somebody deliberately pairs a number. When it is on, exactly one
  // process owns the link: the socket takes a Postgres advisory lock on a connection of its own, so a
  // second replica that starts with the same flag simply stands down instead of fighting for the account.
  const whatsapp = whatsappSocketEnabled() ? await startWhatsAppSocket(cfg.DATABASE_URL, db) : null;

  /**
   * Login codes arrive on their own queue, because they are work rather than a schedule: the api enqueues one
   * when somebody asks for a code and waits for the answer.
   *
   * The consumer is registered on every worker, not only the one holding the socket. A worker that left the job
   * in the queue would be parking a code - it would sit there carrying the digits, and the person would wait out
   * the api's timeout for an answer that was never coming. Failing it answers at once: the job is dropped
   * (removeOnFail) and the login flow falls through to email.
   *
   * Nothing is logged per attempt. A deployment with WhatsApp deliberately off would otherwise write an error
   * for every login, and an alarm that fires constantly is an alarm nobody reads - the state is stated once, in
   * the startup line below, and the reason travels back to the api as the job's failure.
   *
   * The code is nowhere but this job: it is not written to the outbox and the socket stores no body for it, so
   * the only trace of a code is that one was sent.
   */
  const otpWorker = new Worker(
    WHATSAPP_OTP_QUEUE,
    (job) =>
      whatsapp
        ? handleWhatsAppOtpJob(whatsapp, job.data)
        : Promise.reject(new Error('this worker owns no WhatsApp line, so the code was not sent')),
    { connection },
  );

  new Logger('worker').log(
    `worker started: ${workers.length} queues, login codes${whatsapp ? ', whatsapp socket owned' : ' (no socket: a code falls back to email)'}`,
  );
  const stop = async () => {
    // The socket goes first: it has a lock to give back and a link to close politely before the process
    // exits, and a connection dropped mid-close is what leaves the console showing a link that is gone.
    await whatsapp?.stop().catch(() => undefined);
    await otpWorker?.close().catch(() => undefined);
    await Promise.all(workers.map((w) => w.close()));
    connection.disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((err) => {
  // Through the logger rather than console: the worker's logger is already the JSON one by the time this can fire,
  // so a fatal line carries the same service name as the rest and groups with the process that died.
  new Logger('worker').error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
