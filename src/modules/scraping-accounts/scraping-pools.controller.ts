import { Body, Controller, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { DB, schema, type Db } from '../../db/db.js';
import { Inject } from '@nestjs/common';
import { ScrapingPoolStatisticsService } from '../social/scraping-pool-statistics.service.js';

/**
 * The scraping pools, and what they did.
 *
 * A pool is a named set of accounts one job draws on. This is where a person sees which pools exist, what
 * each one is for, which accounts it holds at what priority, and how it has been behaving - without any
 * response carrying a credential, because a secret can be set and rotated but never read back.
 */

const poolRowSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  purpose: z.string().nullable(),
  provider: z.string(),
  enabled: z.boolean(),
  maxActiveAccounts: z.number().int().nullable(),
  accounts: z.array(
    z.object({
      accountId: z.string().uuid(),
      label: z.string(),
      priority: z.number().int(),
      enabled: z.boolean(),
    }),
  ),
});

const statisticsSchema = z.object({
  pool: z.string(),
  provider: z.string(),
  calls: z.number().int(),
  successes: z.number().int(),
  failures: z.number().int(),
  failuresByCode: z.array(z.object({ code: z.string(), count: z.number().int() })),
  items: z.number().int(),
  attributedSpendUsd: z.number(),
  accounts: z.object({
    total: z.number().int(),
    usable: z.number().int(),
    resting: z.number().int(),
    atCeiling: z.number().int(),
    disabled: z.number().int(),
  }),
  lastCallAt: z.coerce.date().nullable(),
  lastError: z
    .object({ code: z.string().nullable(), detail: z.string().nullable(), at: z.coerce.date() })
    .nullable(),
  daily: z.array(
    z.object({
      day: z.string(),
      calls: z.number().int(),
      successes: z.number().int(),
      failures: z.number().int(),
      items: z.number().int(),
    }),
  ),
});

const summarySchema = z.object({
  monthStart: z.coerce.date(),
  pools: z.number().int(),
  calls: z.number().int(),
  successes: z.number().int(),
  failures: z.number().int(),
  items: z.number().int(),
  attributedSpendUsd: z.number(),
  failuresByCode: z.array(z.object({ code: z.string(), count: z.number().int() })),
  accounts: z.object({
    total: z.number().int(),
    usable: z.number().int(),
    resting: z.number().int(),
    atCeiling: z.number().int(),
    disabled: z.number().int(),
  }),
});

const createPoolSchema = z.object({
  name: z.string().trim().min(1).max(80),
  purpose: z.string().trim().max(200).nullable().optional(),
  provider: z.string().trim().toLowerCase().min(2).max(40),
  enabled: z.boolean().default(true),
  maxActiveAccounts: z.number().int().positive().max(1000).nullable().optional(),
});

const updatePoolSchema = z
  .object({
    purpose: z.string().trim().max(200).nullable(),
    enabled: z.boolean(),
    maxActiveAccounts: z.number().int().positive().max(1000).nullable(),
  })
  .partial();

const memberSchema = z.object({
  accountId: z.string().uuid(),
  priority: z.number().int().min(0).max(1000).default(100),
  enabled: z.boolean().default(true),
});

@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('PLATFORM_ADMIN')
@Controller('v1/admin/scraping-pools')
export class ScrapingPoolsController {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly statistics: ScrapingPoolStatisticsService,
  ) {}

  @ZodApi({ summary: 'Every scraping pool, with its members and their priority', response: { schema: poolRowSchema, isArray: true } })
  @Get()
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

  /**
   * The summary across pools. Declared before the `:name` route so a request for "statistics" is not read
   * as a pool called statistics.
   */
  @ZodApi({ summary: 'Pool statistics summed across every pool', response: summarySchema })
  @Get('statistics')
  summary() {
    return this.statistics.summary();
  }

  @ZodApi({ summary: 'One pool: calls, failures by code, items, attributed spend, account state, last seven days', response: statisticsSchema })
  @Get(':name/statistics')
  forPool(@Param('name') name: string) {
    return this.statistics.forPool(name);
  }

  @ZodApi({ summary: 'Create a scraping pool', body: createPoolSchema, response: z.object({ id: z.string().uuid() }), status: 201 })
  @Post()
  async create(@Body(new ZodPipe(createPoolSchema)) body: z.infer<typeof createPoolSchema>) {
    const [created] = await this.db
      .insert(schema.scrapingPools)
      .values({
        name: body.name,
        purpose: body.purpose ?? null,
        provider: body.provider,
        enabled: body.enabled,
        maxActiveAccounts: body.maxActiveAccounts ?? null,
      })
      .returning({ id: schema.scrapingPools.id });
    return created;
  }

  @ZodApi({ summary: 'Change a pool: purpose, enabled, or how many accounts rotate at once', body: updatePoolSchema, response: z.object({ id: z.string().uuid() }) })
  @Patch(':id')
  async update(@Param('id') id: string, @Body(new ZodPipe(updatePoolSchema)) body: z.infer<typeof updatePoolSchema>) {
    const values: Partial<typeof schema.scrapingPools.$inferInsert> = { updatedAt: new Date() };
    if (body.purpose !== undefined) values.purpose = body.purpose;
    if (body.enabled !== undefined) values.enabled = body.enabled;
    if (body.maxActiveAccounts !== undefined) values.maxActiveAccounts = body.maxActiveAccounts;
    await this.db.update(schema.scrapingPools).set(values).where(eq(schema.scrapingPools.id, id));
    return { id };
  }

  @ZodApi({
    summary: 'Put an account in a pool, or change its priority there',
    body: memberSchema,
    response: z.object({ poolId: z.string().uuid(), accountId: z.string().uuid() }),
    status: 201,
  })
  @Post(':id/accounts')
  async addAccount(@Param('id') id: string, @Body(new ZodPipe(memberSchema)) body: z.infer<typeof memberSchema>) {
    await this.db
      .insert(schema.scrapingPoolAccounts)
      .values({ poolId: id, accountId: body.accountId, priority: body.priority, enabled: body.enabled })
      .onConflictDoUpdate({
        target: [schema.scrapingPoolAccounts.poolId, schema.scrapingPoolAccounts.accountId],
        set: { priority: body.priority, enabled: body.enabled },
      });
    return { poolId: id, accountId: body.accountId };
  }
}
