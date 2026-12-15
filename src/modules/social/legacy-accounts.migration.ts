import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';
import { loadKeyPool } from './key-pool.js';
import { PROVIDER_CREDENTIAL_KEY, providerSealKey, sealScrapingSecret } from './scraping-secret.js';

/**
 * Moves the credentials that used to live in configuration into the accounts table, once.
 *
 * `SOCIAL_SCRAPER_KEYS` held a JSON list of keys with their ceilings. That is one credential per
 * deployment and no way to add, disable or inspect one without a redeploy. This reads it, seals each
 * entry and inserts it as the first row for its provider, so nothing has to be re-entered by hand and the
 * collectors keep working through the change.
 *
 * Two rules make this safe to run on every boot:
 *
 * - It is idempotent by `(provider, label)`, and the label is derived from the legacy key's id, so a
 *   second boot finds the row and says so instead of creating a duplicate.
 * - It never logs a secret, only the id of the row it created.
 *
 * And one rule keeps a missing key from becoming an outage: without `PROVIDER_CREDENTIAL_KEY` the
 * migration skips, says once that it skipped and why, and leaves the legacy configuration in place. The
 * pool keeps reading it. "The migration did not run" and "the migration ran and found nothing" are
 * deliberately different lines, because they need different fixes.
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
    const { keys } = loadKeyPool();
    if (keys.length === 0) {
      this.logger.log('scraping account migration: no legacy keys to migrate');
      return;
    }
    for (const key of keys) {
      const label = `legacy:${key.id}`;
      const [existing] = await this.db
        .select({ id: schema.scrapingAccounts.id })
        .from(schema.scrapingAccounts)
        .where(and(eq(schema.scrapingAccounts.provider, key.provider), eq(schema.scrapingAccounts.label, label)));
      if (existing) {
        this.logger.log(`scraping account migration: ${key.provider}/${label} already migrated as ${existing.id}`);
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
      } catch (error) {
        // A unique violation here means another instance migrated the same key in the same boot, which
        // is the outcome this wanted. Anything else is reported and does not stop the application.
        this.logger.warn(`scraping account migration: ${key.provider}/${label} was not created: ${(error as Error).message}`);
      }
    }
  }
}
