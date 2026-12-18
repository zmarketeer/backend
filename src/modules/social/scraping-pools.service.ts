import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';
import { ScrapingKeyPool, hourWindow, monthWindow, type PoolKey } from './key-pool.js';
import {
  POOL_FAILURE_WORDS,
  resolveAcrossPools,
  type PoolAcquireResult,
  type PoolAnswer,
  type PoolLease,
  type ScrapingPoolResolver,
} from './pool-resolver.js';
import { ProviderCredentialKeyMissing, openScrapingSecret } from './scraping-secret.js';
import { ScrapingPoolNotifier } from './scraping-pool-notifier.js';

/**
 * The pool resolver: which account answers a job, and what happens when none can.
 *
 * A job is a name and an ordered list of pools. A pool is a set of accounts at one provider, with a
 * priority and an optional cap on how many of them rotate at once. An account is a credential with the
 * provider's own allowances. Nothing here counts money: the global ceiling is reserved before a lease is
 * asked for, and the only counters are the account's own call windows.
 *
 * Two behaviours come from `pool-resolver.ts` rather than from this file, because they are the contract
 * and not the storage: the ordered fallback across pools, and the failure that names every pool it tried
 * with that pool's own reason. This file supplies one pool's answer and nothing else.
 */
@Injectable()
export class ScrapingPoolsService implements ScrapingPoolResolver {
  private readonly logger = new Logger(ScrapingPoolsService.name);
  private legacyWarned = false;

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly keys: ScrapingKeyPool,
    // Optional because the worker builds this by hand and a test wants the resolution without a bell
    // behind it. A deployment without the notifier resolves accounts exactly the same way.
    @Optional() private readonly notifier?: ScrapingPoolNotifier,
  ) {}

  /**
   * The account a named job should spend, or every reason it could not.
   *
   * A job row that does not exist is not guessed at. The one exception is the transition: while the
   * legacy `SOCIAL_SCRAPER_KEYS` configuration is still the only source, a job with no row falls back to
   * it and says so once, so the collectors keep reading until the migration has run.
   */
  async acquire(jobName: string, now = new Date()): Promise<PoolAcquireResult> {
    const [job] = await this.db.select().from(schema.scrapingJobs).where(eq(schema.scrapingJobs.name, jobName));
    if (!job) {
      const legacy = await this.legacyLease(jobName, now);
      if (legacy) return legacy;
      return {
        ok: false,
        code: 'NO_ACCOUNT_AVAILABLE',
        attempts: [{ pool: jobName, code: 'NO_POOL', detail: `${jobName} is not a configured job` }],
        detail: `No account available: ${jobName} is not a configured job`,
      };
    }
    const result = await resolveAcrossPools(job.pools, (pool) => this.attempt(pool, now));
    // The bell rings on a change, not on a state: the notifier reads what it last said about a pool and
    // stays quiet when nothing has moved.
    if (result.ok) await this.notifier?.observeRecovery(result.lease.pool);
    else await this.notifier?.observeFailures(result.attempts);
    return result;
  }

  /**
   * An account of a provider, outside any job.
   *
   * This exists for one caller: the monthly usage read, which asks a provider what the account has been
   * billed. It is not a scrape and it belongs to no job, so no pool owns it. Everything a job spends goes
   * through `acquire` and never through this.
   */
  async acquireProvider(provider: string, now = new Date()): Promise<PoolAcquireResult> {
    const rows = await this.db
      .select()
      .from(schema.scrapingAccounts)
      .where(and(eq(schema.scrapingAccounts.provider, provider), eq(schema.scrapingAccounts.enabled, true)));
    if (rows.length === 0) {
      const legacy = await this.legacyLease(provider, now);
      if (legacy) return legacy;
      return {
        ok: false,
        code: 'NO_ACCOUNT_AVAILABLE',
        attempts: [{ pool: provider, code: 'NO_ACCOUNT', detail: `no account is configured for ${provider}` }],
        detail: `No account available: ${provider} has no enabled account`,
      };
    }
    const opened: { key: PoolKey; priority: number; persisted: boolean }[] = [];
    for (const row of rows) {
      try {
        opened.push({
          key: {
            id: row.id,
            provider: row.provider,
            label: row.label,
            secret: openScrapingSecret(row.secretSealed),
            hourlyLimit: row.hourlyCallCeiling,
            monthlyLimit: row.monthlyCallCeiling,
            lastUsedAt: row.lastUsedAt,
          },
          priority: 100,
          persisted: true,
        });
      } catch (error) {
        if (error instanceof ProviderCredentialKeyMissing) {
          return {
            ok: false,
            code: 'NO_ACCOUNT_AVAILABLE',
            attempts: [{ pool: provider, code: 'CREDENTIAL_UNREADABLE', detail: error.message }],
            detail: `No account available: ${provider} ${POOL_FAILURE_WORDS.CREDENTIAL_UNREADABLE}`,
          };
        }
      }
    }
    if (opened.length === 0) {
      return {
        ok: false,
        code: 'NO_ACCOUNT_AVAILABLE',
        attempts: [{ pool: provider, code: 'CREDENTIAL_UNREADABLE', detail: `${provider} accounts do not open` }],
        detail: `No account available: ${provider} ${POOL_FAILURE_WORDS.CREDENTIAL_UNREADABLE}`,
      };
    }
    const answer = await this.pick({ poolName: provider, provider, usable: opened, now });
    if (answer.ok) return { ok: true, lease: answer.lease };
    return {
      ok: false,
      code: 'NO_ACCOUNT_AVAILABLE',
      attempts: [{ pool: provider, code: answer.code, detail: answer.detail }],
      detail: `No account available: ${provider} ${POOL_FAILURE_WORDS[answer.code]}`,
    };
  }

  /** One pool's answer: the account it chose, or why it has none. */
  private async attempt(poolName: string, now: Date): Promise<PoolAnswer> {
    const [pool] = await this.db.select().from(schema.scrapingPools).where(eq(schema.scrapingPools.name, poolName));
    if (!pool) return { ok: false, code: 'NO_POOL', detail: `${poolName} is not a configured pool` };
    if (!pool.enabled) return { ok: false, code: 'POOL_DISABLED', detail: `${poolName} was switched off` };
    const members = await this.db
      .select({ account: schema.scrapingAccounts, priority: schema.scrapingPoolAccounts.priority })
      .from(schema.scrapingPoolAccounts)
      .innerJoin(schema.scrapingAccounts, eq(schema.scrapingPoolAccounts.accountId, schema.scrapingAccounts.id))
      .where(
        and(
          eq(schema.scrapingPoolAccounts.poolId, pool.id),
          eq(schema.scrapingPoolAccounts.enabled, true),
          eq(schema.scrapingAccounts.enabled, true),
        ),
      );
    if (members.length === 0) return { ok: false, code: 'NO_ACCOUNT', detail: `${poolName} has no enabled account` };
    const opened: { key: PoolKey; priority: number; persisted: boolean }[] = [];
    let unreadable = 0;
    for (const member of members) {
      try {
        opened.push({
          key: {
            id: member.account.id,
            provider: member.account.provider,
            label: member.account.label,
            secret: openScrapingSecret(member.account.secretSealed),
            hourlyLimit: member.account.hourlyCallCeiling,
            monthlyLimit: member.account.monthlyCallCeiling,
            lastUsedAt: member.account.lastUsedAt,
          },
          priority: member.priority,
          persisted: true,
        });
      } catch (error) {
        // A missing sealing key fails every account the same way, and it is a config problem rather
        // than a bad row, so it is reported as itself instead of as a pool with nothing in it.
        if (error instanceof ProviderCredentialKeyMissing) {
          return { ok: false, code: 'CREDENTIAL_UNREADABLE', detail: error.message };
        }
        unreadable += 1;
      }
    }
    if (opened.length === 0) {
      return {
        ok: false,
        code: 'CREDENTIAL_UNREADABLE',
        detail: `${poolName} has ${unreadable} account(s) whose credentials do not open`,
      };
    }
    return this.pick({ poolName, provider: pool.provider, usable: opened, now, maxActive: pool.maxActiveAccounts });
  }

  /**
   * Orders a pool's accounts and takes the first one that can be spent.
   *
   * Least-recently-used first, then the pool's own priority, then the id: an account that has never been
   * used runs before one that answered a minute ago, so several accounts are actually several and a dead
   * one drops out of the order rather than being discovered in a log. `maxActiveAccounts` caps how many
   * of them may be in rotation at once, applied after the order so the cap takes the accounts the pool
   * prefers rather than an arbitrary slice.
   */
  private async pick(input: {
    poolName: string;
    provider: string;
    usable: { key: PoolKey; priority: number; persisted: boolean }[];
    now: Date;
    maxActive?: number | null;
  }): Promise<PoolAnswer> {
    const { poolName, provider, usable, now, maxActive } = input;
    const ordered = usable.sort((a, b) => {
      const aUsed = a.key.lastUsedAt ? a.key.lastUsedAt.getTime() : 0;
      const bUsed = b.key.lastUsedAt ? b.key.lastUsedAt.getTime() : 0;
      if (aUsed !== bUsed) return aUsed - bUsed;
      if (a.priority !== b.priority) return a.priority - b.priority;
      return a.key.id.localeCompare(b.key.id);
    });
    const active = maxActive && maxActive > 0 ? ordered.slice(0, maxActive) : ordered;
    const resting = await this.keys.restingAccounts(active.map((entry) => entry.key.id), now);
    let restingCount = 0;
    let atCeiling = 0;
    for (const entry of active) {
      if (resting.has(entry.key.id)) {
        restingCount += 1;
        continue;
      }
      if (await this.keys.takeSlot(entry.key, hourWindow(now), monthWindow(now))) {
        // Only an account that exists as a row can be marked as used. The legacy configuration's keys
        // have their own ids and no row, and writing one would fail on a non-uuid rather than on meaning.
        if (entry.persisted) {
          await this.db
            .update(schema.scrapingAccounts)
            .set({ lastUsedAt: now, updatedAt: now })
            .where(eq(schema.scrapingAccounts.id, entry.key.id));
        }
        const lease: PoolLease = { pool: poolName, accountId: entry.key.id, provider: provider, secret: entry.key.secret };
        return { ok: true, lease };
      }
      atCeiling += 1;
    }
    if (restingCount > 0) {
      const soonest = [...resting.values()].sort((a, b) => a.until.getTime() - b.until.getTime())[0];
      const reason = soonest?.reason ? ` (${soonest.reason})` : '';
      return {
        ok: false,
        code: 'ALL_RESTING',
        detail: `${poolName}: ${restingCount} account(s) resting${reason}, the first until ${soonest?.until.toISOString() ?? 'unknown'}`,
      };
    }
    if (atCeiling > 0) return { ok: false, code: 'ALL_AT_CEILING', detail: `${poolName}: ${atCeiling} account(s) at their call ceiling` };
    return { ok: false, code: 'NO_ACCOUNT', detail: `${poolName} has no account that can be spent` };
  }

  /**
   * The bridge while the accounts have no rows: the legacy configuration answers, once named in the log.
   * Removed with the migration that fills the tables.
   */
  private async legacyLease(name: string, now: Date): Promise<PoolAcquireResult | null> {
    const legacy = await this.keys.legacyAccounts(name);
    if (legacy.length === 0) return null;
    if (!this.legacyWarned) {
      this.logger.warn(`scraping pools: "${name}" has no job or pool row, so the legacy SOCIAL_SCRAPER_KEYS configuration answered`);
      this.legacyWarned = true;
    }
    const answer = await this.pick({
      poolName: name,
      provider: name,
      usable: legacy.map((key) => ({ key, priority: 100, persisted: false })),
      now,
    });
    if (answer.ok) return { ok: true, lease: answer.lease };
    return {
      ok: false,
      code: 'NO_ACCOUNT_AVAILABLE',
      attempts: [{ pool: name, code: answer.code, detail: answer.detail }],
      detail: `No account available: ${name} ${POOL_FAILURE_WORDS[answer.code]}`,
    };
  }

  async reportRateLimited(accountId: string, retryAfterSeconds: number | null, detail?: string, now = new Date()): Promise<Date> {
    return this.keys.reportRateLimited(accountId, retryAfterSeconds, now, detail);
  }

  async reportAuthRejected(accountId: string, detail: string, now = new Date()): Promise<Date> {
    return this.keys.reportAuthRejected(accountId, detail, now);
  }

  async reportFailure(accountId: string, code: string, now = new Date()): Promise<void> {
    await this.keys.reportFailure(accountId, code, now);
  }

  async reportOk(accountId: string, now = new Date()): Promise<void> {
    await this.keys.reportOk(accountId, now);
  }
}
