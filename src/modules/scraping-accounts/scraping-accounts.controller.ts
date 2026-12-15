import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Req, UseGuards } from '@nestjs/common';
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
  enabled: z.boolean(),
  priority: z.number().int(),
  hourlyCallCeiling: z.number().int().nullable(),
  monthlyCallCeiling: z.number().int().nullable(),
  hourlyUsed: z.number().int(),
  monthlyUsed: z.number().int(),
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
  constructor(private readonly accounts: ScrapingAccountsService) {}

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
