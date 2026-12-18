import { Inject, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';

@Injectable()
export class ScrapingPoolsAdminService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async list() {
    const pools = await this.db.select().from(schema.scrapingPools).orderBy(schema.scrapingPools.name);
    const members = await this.db
      .select({
        poolId: schema.scrapingPoolAccounts.poolId,
        accountId: schema.scrapingPoolAccounts.accountId,
        priority: schema.scrapingPoolAccounts.priority,
        enabled: schema.scrapingPoolAccounts.enabled,
        label: schema.scrapingAccounts.label,
      })
      .from(schema.scrapingPoolAccounts)
      .innerJoin(schema.scrapingAccounts, eq(schema.scrapingPoolAccounts.accountId, schema.scrapingAccounts.id));
    return pools.map((pool) => ({
      id: pool.id,
      name: pool.name,
      purpose: pool.purpose,
      provider: pool.provider,
      enabled: pool.enabled,
      maxActiveAccounts: pool.maxActiveAccounts,
      accounts: members
        .filter((member) => member.poolId === pool.id)
        .map((member) => ({ accountId: member.accountId, label: member.label, priority: member.priority, enabled: member.enabled })),
    }));
  }

  async create(input: {
    name: string;
    purpose?: string | null;
    provider: string;
    enabled: boolean;
    maxActiveAccounts?: number | null;
  }) {
    const [created] = await this.db
      .insert(schema.scrapingPools)
      .values({
        name: input.name,
        purpose: input.purpose ?? null,
        provider: input.provider,
        enabled: input.enabled,
        maxActiveAccounts: input.maxActiveAccounts ?? null,
      })
      .returning({ id: schema.scrapingPools.id });
    return created;
  }

  async update(
    id: string,
    patch: { purpose?: string | null; enabled?: boolean; maxActiveAccounts?: number | null },
  ) {
    const values: Partial<typeof schema.scrapingPools.$inferInsert> = { updatedAt: new Date() };
    if (patch.purpose !== undefined) values.purpose = patch.purpose;
    if (patch.enabled !== undefined) values.enabled = patch.enabled;
    if (patch.maxActiveAccounts !== undefined) values.maxActiveAccounts = patch.maxActiveAccounts;
    await this.db.update(schema.scrapingPools).set(values).where(eq(schema.scrapingPools.id, id));
    return { id };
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
