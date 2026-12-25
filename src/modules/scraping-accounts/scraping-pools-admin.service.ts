import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';
import { ScrapingKeyPool } from '../social/key-pool.js';

@Injectable()
export class ScrapingPoolsAdminService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly pool: ScrapingKeyPool,
  ) {}

  async list() {
    const pools = await this.db.select().from(schema.scrapingPools).orderBy(schema.scrapingPools.name);
    // The member row carries the account's own quota facts, so the pool card's table is one call rather than
    // one call per row: a screen that has to ask again for every ceiling is a screen that flickers.
    const members = await this.db
      .select({
        poolId: schema.scrapingPoolAccounts.poolId,
        accountId: schema.scrapingPoolAccounts.accountId,
        priority: schema.scrapingPoolAccounts.priority,
        enabled: schema.scrapingPoolAccounts.enabled,
        label: schema.scrapingAccounts.label,
        provider: schema.scrapingAccounts.provider,
        secretTail: schema.scrapingAccounts.secretTail,
        plan: schema.scrapingAccounts.plan,
        quotaUnit: schema.scrapingAccounts.quotaUnit,
        hourlyCallCeiling: schema.scrapingAccounts.hourlyCallCeiling,
        monthlyCallCeiling: schema.scrapingAccounts.monthlyCallCeiling,
        accountEnabled: schema.scrapingAccounts.enabled,
        lastErrorCode: schema.scrapingAccounts.lastErrorCode,
        consecutiveFailures: schema.scrapingAccounts.consecutiveFailures,
      })
      .from(schema.scrapingPoolAccounts)
      .innerJoin(schema.scrapingAccounts, eq(schema.scrapingPoolAccounts.accountId, schema.scrapingAccounts.id));
    // One status read per provider the accounts belong to, not one per account.
    const usage = new Map<string, { hourlyUsed: number; monthlyUsed: number; cooldownUntil: Date | null }>();
    for (const provider of [...new Set(members.map((member) => member.provider))]) {
      for (const status of await this.pool.status(provider)) {
        usage.set(status.id, {
          hourlyUsed: status.hourlyUsed,
          monthlyUsed: status.monthlyUsed,
          cooldownUntil: status.restingUntil ?? null,
        });
      }
    }
    return pools.map((pool) => ({
      id: pool.id,
      name: pool.name,
      purpose: pool.purpose,
      provider: pool.provider,
      enabled: pool.enabled,
      maxActiveAccounts: pool.maxActiveAccounts,
      rotationStrategy: pool.rotationStrategy,
      accounts: members
        .filter((member) => member.poolId === pool.id)
        .map((member) => ({
          accountId: member.accountId,
          label: member.label,
          priority: member.priority,
          enabled: member.enabled,
          provider: member.provider,
          secretTail: member.secretTail,
          plan: member.plan,
          quotaUnit: member.quotaUnit,
          hourlyCallCeiling: member.hourlyCallCeiling,
          monthlyCallCeiling: member.monthlyCallCeiling,
          // The counters and the state beside the ceilings, so the quota column and the status chip do not
          // need a second call each. A row that cannot be read is said plainly rather than shown as zero.
          hourlyUsed: usage.get(member.accountId)?.hourlyUsed ?? null,
          monthlyUsed: usage.get(member.accountId)?.monthlyUsed ?? null,
          cooldownUntil: usage.get(member.accountId)?.cooldownUntil ?? null,
          state: !member.accountEnabled
            ? 'DISABLED'
            : usage.get(member.accountId)?.cooldownUntil
              ? 'COOLING_DOWN'
              : 'ACTIVE',
        })),
    }));
  }

  async create(input: {
    name: string;
    purpose?: string | null;
    provider: string;
    enabled: boolean;
    maxActiveAccounts?: number | null;
    rotationStrategy?: 'ROUND_ROBIN' | 'PRIORITY' | 'LEAST_USED';
  }) {
    const [created] = await this.db
      .insert(schema.scrapingPools)
      .values({
        name: input.name,
        purpose: input.purpose ?? null,
        provider: input.provider,
        enabled: input.enabled,
        maxActiveAccounts: input.maxActiveAccounts ?? null,
        rotationStrategy: input.rotationStrategy ?? 'ROUND_ROBIN',
      })
      .returning({ id: schema.scrapingPools.id });
    return created;
  }

  async update(
    id: string,
    patch: {
      name?: string;
      purpose?: string | null;
      enabled?: boolean;
      maxActiveAccounts?: number | null;
      rotationStrategy?: 'ROUND_ROBIN' | 'PRIORITY' | 'LEAST_USED';
    },
  ) {
    const values: Partial<typeof schema.scrapingPools.$inferInsert> = { updatedAt: new Date() };
    // The pool's own edit action changes its name too: a pool named for a job that was renamed is a screen
    // that lies about which job spends it.
    if (patch.name !== undefined) values.name = patch.name;
    if (patch.rotationStrategy !== undefined) values.rotationStrategy = patch.rotationStrategy;
    if (patch.purpose !== undefined) values.purpose = patch.purpose;
    if (patch.enabled !== undefined) values.enabled = patch.enabled;
    if (patch.maxActiveAccounts !== undefined) values.maxActiveAccounts = patch.maxActiveAccounts;
    await this.db.update(schema.scrapingPools).set(values).where(eq(schema.scrapingPools.id, id));
    return { id };
  }

  /** Change a membership's priority or its enabled flag, without touching the account itself. */
  async updateAccount(poolId: string, accountId: string, patch: { priority?: number; enabled?: boolean }) {
    const values: Partial<typeof schema.scrapingPoolAccounts.$inferInsert> = {};
    if (patch.priority !== undefined) values.priority = patch.priority;
    if (patch.enabled !== undefined) values.enabled = patch.enabled;
    if (Object.keys(values).length === 0) return { poolId, accountId };
    await this.db
      .update(schema.scrapingPoolAccounts)
      .set(values)
      .where(and(eq(schema.scrapingPoolAccounts.poolId, poolId), eq(schema.scrapingPoolAccounts.accountId, accountId)));
    return { poolId, accountId };
  }

  /** Take an account out of a pool. The account itself stays, with its other pools and its history. */
  async removeAccount(poolId: string, accountId: string) {
    await this.db
      .delete(schema.scrapingPoolAccounts)
      .where(and(eq(schema.scrapingPoolAccounts.poolId, poolId), eq(schema.scrapingPoolAccounts.accountId, accountId)));
    return { poolId, accountId };
  }

  async addAccount(poolId: string, input: { accountId: string; priority: number; enabled: boolean }) {
    await this.db
      .insert(schema.scrapingPoolAccounts)
      .values({ poolId, accountId: input.accountId, priority: input.priority, enabled: input.enabled })
      .onConflictDoUpdate({
        target: [schema.scrapingPoolAccounts.poolId, schema.scrapingPoolAccounts.accountId],
        set: { priority: input.priority, enabled: input.enabled },
      });
    return { poolId, accountId: input.accountId };
  }
}
