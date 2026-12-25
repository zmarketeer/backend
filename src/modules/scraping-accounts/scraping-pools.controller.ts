import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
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
  /** How the pool picks between its accounts. */
  rotationStrategy: z.enum(['ROUND_ROBIN', 'PRIORITY', 'LEAST_USED']),
  accounts: z.array(
    z.object({
      accountId: z.string().uuid(),
      label: z.string(),
      priority: z.number().int(),
      enabled: z.boolean(),
      provider: z.string(),
      /** The masked tail of the credential: the only part of it any read carries. */
      secretTail: z.string().nullable(),
      plan: z.string().nullable(),
      /** What the plan is billed in, so a bar's number has a unit. */
      quotaUnit: z.enum(['REQUESTS', 'COMPUTE_UNITS']),
      hourlyCallCeiling: z.number().int().nullable(),
      monthlyCallCeiling: z.number().int().nullable(),
      hourlyUsed: z.number().int().nullable(),
      monthlyUsed: z.number().int().nullable(),
      /** Set while the account is resting after a provider refusal. */
      cooldownUntil: z.coerce.date().nullable(),
      state: z.enum(['ACTIVE', 'COOLING_DOWN', 'DISABLED']),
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
  today: z.object({ calls: z.number().int(), successes: z.number().int(), failures: z.number().int() }),
  /** Null when no call has measured a duration yet - not zero. */
  avgResponseMs: z.number().int().nullable(),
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
  today: z.object({ calls: z.number().int(), successes: z.number().int(), failures: z.number().int() }),
  avgResponseMs: z.number().int().nullable(),
  /** The credit tile, one row per billing unit, with the coverage the figure actually covers. */
  credit: z.array(
    z.object({
      unit: z.string(),
      ceiling: z.number().int(),
      used: z.number().int(),
      remaining: z.number().int(),
      percentAvailable: z.number().nullable(),
      coveredAccounts: z.number().int(),
      totalAccounts: z.number().int(),
    }),
  ),
});

const rotationStrategySchema = z.enum(['ROUND_ROBIN', 'PRIORITY', 'LEAST_USED']);

const createPoolSchema = z.object({
  name: z.string().trim().min(1).max(80),
  purpose: z.string().trim().max(200).nullable().optional(),
  provider: z.string().trim().toLowerCase().min(2).max(40),
  enabled: z.boolean().default(true),
  maxActiveAccounts: z.number().int().positive().max(1000).nullable().optional(),
  // Round-robin is what the pool already does, so it is the default rather than a new behaviour to choose.
  rotationStrategy: rotationStrategySchema.default('ROUND_ROBIN'),
});

const updatePoolSchema = z
  .object({
    // The pool's own edit action changes these three as well as how it rotates.
    name: z.string().trim().min(1).max(80),
    purpose: z.string().trim().max(200).nullable(),
    enabled: z.boolean(),
    maxActiveAccounts: z.number().int().positive().max(1000).nullable(),
    rotationStrategy: rotationStrategySchema,
  })
  .partial();

const memberPatchSchema = z
  .object({
    priority: z.number().int().min(0).max(1000),
    enabled: z.boolean(),
  })
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Nothing to update');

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
    summary: 'Change a membership: its priority, or whether the pool may spend it',
    body: memberPatchSchema,
    response: z.object({ poolId: z.string().uuid(), accountId: z.string().uuid() }),
  })
  @Patch(':id/accounts/:accountId')
  updateAccount(
    @Param('id') id: string,
    @Param('accountId', ParseUUIDPipe) accountId: string,
    @Body(new ZodPipe(memberPatchSchema)) body: z.infer<typeof memberPatchSchema>,
  ) {
    return this.pools.updateAccount(id, accountId, body);
  }

  @ZodApi({
    summary: 'Take an account out of a pool',
    response: z.object({ poolId: z.string().uuid(), accountId: z.string().uuid() }),
  })
  @Delete(':id/accounts/:accountId')
  removeAccount(@Param('id') id: string, @Param('accountId', ParseUUIDPipe) accountId: string) {
    return this.pools.removeAccount(id, accountId);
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
