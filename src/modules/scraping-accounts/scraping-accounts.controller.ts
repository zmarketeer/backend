import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import {
  ScrapingAccountsService,
  createScrapingAccountSchema,
  updateScrapingAccountSchema,
} from './scraping-accounts.service.js';
import { ScrapingPoolStatisticsService } from '../social/scraping-pool-statistics.service.js';

/**
 * The scraping accounts, for the console.
 *
 * A scraping account is an account at a metered provider that a scrape is spent from. Several may exist
 * per provider, and the pool picks between them; this is where they are added, disabled and inspected.
 * No response here carries a credential: a secret can be set and rotated, never read back.
 */

const accountRowSchema = z.object({
  id: z.string().uuid(),
  provider: z.string(),
  label: z.string(),
  /** The last four characters of the credential, and the only part of it any read ever carries. */
  secretTail: z.string().nullable(),
  /** The plan's own name, or null when nobody has typed one. */
  plan: z.string().nullable(),
  /** What the plan is billed in, so a quota bar has a unit. */
  quotaUnit: z.enum(['REQUESTS', 'COMPUTE_UNITS']),
  /** The pools this account serves. */
  poolNames: z.array(z.string()),
  /** Mean calls per day over the last seven days; null when it has never been spent. */
  avgDailyCalls: z.number().nullable(),
  enabled: z.boolean(),
  hourlyCallCeiling: z.number().int().nullable(),
  monthlyCallCeiling: z.number().int().nullable(),
  hourlyUsed: z.number().int().nullable(),
  monthlyUsed: z.number().int().nullable(),
  lastUsedAt: z.coerce.date().nullable(),
  lastOkAt: z.coerce.date().nullable(),
  consecutiveFailures: z.number().int(),
  lastErrorCode: z.string().nullable(),
  cooldown: z
    .object({
      until: z.coerce.date(),
      reason: z.string().nullable(),
      detail: z.string().nullable(),
    })
    .nullable(),
  /** False when the row exists and its credential cannot be opened: the sealing key is missing or changed. */
  readable: z.boolean(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

const listSchema = z.object({
  /** Whether PROVIDER_CREDENTIAL_KEY is set. When false, the accounts exist and cannot be used. */
  sealingKeyPresent: z.boolean(),
  sealingKeyName: z.string(),
  accounts: z.array(accountRowSchema),
});

const idSchema = z.object({ id: z.string().uuid() });

@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('PLATFORM_ADMIN')
@Controller('v1/admin/scraping-accounts')
export class ScrapingAccountsController {
  constructor(
    private readonly accounts: ScrapingAccountsService,
    private readonly statistics: ScrapingPoolStatisticsService,
  ) {}

  @ZodApi({
    summary: 'Every scraping account, with its usage, its ceilings and any rest in force',
    response: listSchema,
  })
  @Get()
  list() {
    return this.accounts.list();
  }

  @ZodApi({
    summary: 'Add a scraping account. The secret is sealed and never returned.',
    body: createScrapingAccountSchema,
    response: idSchema,
    status: 201,
  })
  @Post()
  create(@Body(new ZodPipe(createScrapingAccountSchema)) body: z.infer<typeof createScrapingAccountSchema>, @Req() req: { user?: { id: string } }) {
    return this.accounts.create(body, req.user?.id ?? null);
  }

  /**
   * One account, across every pool it serves. The only view where figures from several pools are added
   * together, because the account is the unit that spends and the ceilings belong to it.
   */
  @ZodApi({
    summary: 'One account across every pool it serves: usage against its ceilings, calls, failures, pools',
    response: z.object({
      accountId: z.string().uuid(),
      label: z.string(),
      provider: z.string(),
      enabled: z.boolean(),
      hourly: z.object({ used: z.number().int(), ceiling: z.number().int().nullable() }),
      monthly: z.object({ used: z.number().int(), ceiling: z.number().int().nullable() }),
      calls: z.number().int(),
      successes: z.number().int(),
      failures: z.number().int(),
      failuresByCode: z.array(z.object({ code: z.string(), count: z.number().int() })),
      items: z.number().int(),
      pools: z.array(z.string()),
      lastCallAt: z.coerce.date().nullable(),
      lastError: z.object({ code: z.string().nullable(), detail: z.string().nullable(), at: z.coerce.date() }).nullable(),
      restingUntil: z.coerce.date().nullable(),
      restReason: z.string().nullable(),
    }),
  })
  @Get(':id/statistics')
  forAccount(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.statistics.forAccount(id);
  }

  @ZodApi({
    summary: 'Ask the provider whether this account still works, without writing anything',
    response: z.object({ ok: z.boolean(), detail: z.string() }),
  })
  @Post(':id/verify')
  verify(@Param('id', ParseUUIDPipe) id: string) {
    return this.accounts.verify(id);
  }

  @ZodApi({ summary: 'Remove an account, refused while a pool still names it', response: z.object({ id: z.string().uuid() }) })
  @Delete(':id')
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.accounts.remove(id);
  }

  @ZodApi({
    summary: 'Change a scraping account: label, ceilings, priority, enabled, or a rotated secret',
    body: updateScrapingAccountSchema,
    response: idSchema,
  })
  @Patch(':id')
  update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(updateScrapingAccountSchema)) body: z.infer<typeof updateScrapingAccountSchema>,
  ) {
    return this.accounts.update(id, body);
  }
}
