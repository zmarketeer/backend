import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { Public } from '../auth/jwt-auth.guard.js';

const healthSchema = z.object({ status: z.literal('ok') });

@ApiTags('health')
@Controller('health')
export class HealthController {
  @ZodApi({ summary: 'Liveness probe; no database access', response: healthSchema })
  @Public() @Get()
  check() {
    return { status: 'ok' };
  }
}
