import { Body, Controller, Get, Param, Patch, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ScrapingWorkersService } from './scraping-workers.service.js';

/**
 * The five system workers and the pool each one draws from.
 *
 * The mapping lived in `scraping_jobs` with no route to read or change it, so a pool could be built and
 * nothing would spend it. This is that door: five rows, always five, and the pool a worker names is the
 * first one its job tries.
 */
const workerSchema = z.object({
  code: z.string(),
  label: z.string(),
  /** The collector job behind the worker, as the adapter asks for it by name. */
  job: z.string(),
  poolId: z.string().uuid().nullable(),
  poolName: z.string().nullable(),
});

const assignSchema = z.object({
  /** The pool this worker should draw from, or null to leave it unassigned. */
  poolId: z.string().uuid().nullable(),
});

@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('PLATFORM_ADMIN')
@Controller('v1/admin/scraping-workers')
export class ScrapingWorkersController {
  constructor(private readonly workers: ScrapingWorkersService) {}

  @ZodApi({ summary: 'The five system workers, each with the pool it draws from', response: { schema: workerSchema, isArray: true } })
  @Get()
  list() {
    return this.workers.list();
  }

  @ZodApi({ summary: 'Point a worker at a pool, or at none', body: assignSchema, response: workerSchema })
  @Patch(':code')
  assign(@Param('code') code: string, @Body(new ZodPipe(assignSchema)) body: z.infer<typeof assignSchema>) {
    return this.workers.assign(code, body.poolId);
  }
}
