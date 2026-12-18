import { Body, Controller, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ScrapingPoolStatisticsService } from '../social/scraping-pool-statistics.service.js';
import { ScrapingPoolsAdminService } from './scraping-pools-admin.service.js';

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
    private readonly pools: ScrapingPoolsAdminService,
    private readonly statistics: ScrapingPoolStatisticsService,
  ) {}

  @ZodApi({ summary: 'Every scraping pool, with its members and their priority', response: { schema: poolRowSchema, isArray: true } })
  @Get()
  list() {
    return this.pools.list();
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
  create(@Body(new ZodPipe(createPoolSchema)) body: z.infer<typeof createPoolSchema>) {
    return this.pools.create(body);
  }

  @ZodApi({ summary: 'Change a pool: purpose, enabled, or how many accounts rotate at once', body: updatePoolSchema, response: z.object({ id: z.string().uuid() }) })
  @Patch(':id')
  update(@Param('id') id: string, @Body(new ZodPipe(updatePoolSchema)) body: z.infer<typeof updatePoolSchema>) {
    return this.pools.update(id, body);
  }

  @ZodApi({
    summary: 'Put an account in a pool, or change its priority there',
    body: memberSchema,
    response: z.object({ poolId: z.string().uuid(), accountId: z.string().uuid() }),
    status: 201,
  })
  @Post(':id/accounts')
  addAccount(@Param('id') id: string, @Body(new ZodPipe(memberSchema)) body: z.infer<typeof memberSchema>) {
    return this.pools.addAccount(id, body);
  }
}
