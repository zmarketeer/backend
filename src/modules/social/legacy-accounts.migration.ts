import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';
import { loadKeyPool } from './key-pool.js';
import { PROVIDER_CREDENTIAL_KEY, providerSealKey, sealScrapingSecret } from './scraping-secret.js';

/**
 * The pools the collectors already run as, named.
 *
 * Two jobs exist today: reading a profile's numbers, and reading a post's engagement. They share one
 * account today, which is exactly why they are seeded as two pools over the same account - so that moving
 * one of them onto its own accounts later is a membership change rather than a code change, and so that a
 * refusal on one job can be seen as that job's refusal instead of the provider's.
 */
const SEEDED_POOLS = [
  { name: 'instagram-profile', provider: 'apify', purpose: 'قراءة أرقام حساب إنستجرام' },
  { name: 'post-engagement', provider: 'apify', purpose: 'قراءة تفاعل منشور على إنستجرام' },
] as const;

/**
 * Moves the credentials that used to live in configuration into the accounts table, once, and names the
 * pools and jobs the collectors already run as.
 *
 * `SOCIAL_SCRAPER_KEYS` held a JSON list of keys with their ceilings. That is one credential per
 * deployment and no way to add, disable or inspect one without a redeploy. This reads it, seals each
 * entry and inserts it as the first account for its provider, then puts that account in both seeded pools
 * and creates the two jobs that name them, so nothing has to be re-entered by hand and the collectors
 * keep working through the change.
 *
 * Three rules make this safe to run on every boot:
 *
 * - It is idempotent by `(provider, label)` for accounts, by name for pools and jobs, and by the pair for
 *   membership, so a second boot finds what exists and says so instead of creating a duplicate.
 * - It never logs a secret, only the id of a row it created.
 * - Without `PROVIDER_CREDENTIAL_KEY` it skips, says once that it skipped and why, and leaves the legacy
 *   configuration in place, which the resolver still reads. "The migration did not run" and "the
 *   migration ran and found nothing" are deliberately different lines: they need different fixes.
 */
@Injectable()
export class LegacyScrapingAccountsMigration implements OnApplicationBootstrap {
  private readonly logger = new Logger('ScrapingAccountsMigration');

  constructor(@Inject(DB) private readonly db: Db) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!providerSealKey()) {
      this.logger.warn(
        `scraping account migration skipped: ${PROVIDER_CREDENTIAL_KEY} is not set, so the legacy SOCIAL_SCRAPER_KEYS configuration stays in use`,
      );
      return;
    }
    const accountIds = await this.migrateAccounts();
    if (accountIds.length === 0) {
      this.logger.log('scraping account migration: no legacy keys to migrate');
      return;
    }
    const poolIds = await this.seedPools();
    for (const poolId of poolIds) {
      for (const accountId of accountIds) {
        await this.addMember(poolId, accountId);
      }
    }
    for (const pool of SEEDED_POOLS) await this.seedJob(pool.name);
  }

  /** One row per configured key, sealed. Returns the ids that are now in the table, migrated or already there. */
  private async migrateAccounts(): Promise<string[]> {
    const { keys } = loadKeyPool();
    const ids: string[] = [];
    for (const key of keys) {
      const label = `legacy:${key.id}`;
      const [existing] = await this.db
        .select({ id: schema.scrapingAccounts.id })
        .from(schema.scrapingAccounts)
        .where(and(eq(schema.scrapingAccounts.provider, key.provider), eq(schema.scrapingAccounts.label, label)));
      if (existing) {
        this.logger.log(`scraping account migration: ${key.provider}/${label} already migrated as ${existing.id}`);
        ids.push(existing.id);
        continue;
      }
      try {
        const [created] = await this.db
          .insert(schema.scrapingAccounts)
          .values({
            provider: key.provider,
            label,
            secretSealed: sealScrapingSecret(key.secret),
            hourlyCallCeiling: key.hourlyLimit,
            monthlyCallCeiling: key.monthlyLimit,
          })
          .returning({ id: schema.scrapingAccounts.id });
        this.logger.log(`scraping account migration: created ${created.id} for ${key.provider}/${label}`);
        ids.push(created.id);
      } catch (error) {
        // A unique violation here means another instance migrated the same key in the same boot, which is
        // the outcome this wanted. Anything else is reported and does not stop the application.
        this.logger.warn(`scraping account migration: ${key.provider}/${label} was not created: ${(error as Error).message}`);
      }
    }
    return ids;
  }

  private async seedPools(): Promise<string[]> {
    const ids: string[] = [];
    for (const pool of SEEDED_POOLS) {
      const [existing] = await this.db.select({ id: schema.scrapingPools.id }).from(schema.scrapingPools).where(eq(schema.scrapingPools.name, pool.name));
      if (existing) {
        ids.push(existing.id);
        continue;
      }
      const [created] = await this.db
        .insert(schema.scrapingPools)
        .values({ name: pool.name, provider: pool.provider, purpose: pool.purpose })
        .returning({ id: schema.scrapingPools.id });
      this.logger.log(`scraping account migration: created pool ${pool.name} as ${created.id}`);
      ids.push(created.id);
    }
    return ids;
  }

  private async addMember(poolId: string, accountId: string): Promise<void> {
    await this.db
      .insert(schema.scrapingPoolAccounts)
      .values({ poolId, accountId, priority: 100, enabled: true })
      .onConflictDoNothing();
  }

  private async seedJob(name: string): Promise<void> {
    const [existing] = await this.db.select({ id: schema.scrapingJobs.id }).from(schema.scrapingJobs).where(eq(schema.scrapingJobs.name, name));
    if (existing) return;
    await this.db.insert(schema.scrapingJobs).values({ name, pools: [name] });
    this.logger.log(`scraping account migration: created job ${name} over pool ${name}`);
  }
}
