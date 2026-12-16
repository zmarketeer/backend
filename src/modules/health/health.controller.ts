import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { Public } from '../auth/jwt-auth.guard.js';
import { brandHeaderMismatches } from '../brands/brand-workspace.guard.js';

const healthSchema = z.object({
  status: z.literal('ok'),
  // A client that names a brand its token does not claim, counted since this process started. Zero is the
  // expected reading; anything else names a stale client or a caller reaching across brands, and it is here
  // because a log line is not readable after a restart.
  brandHeaderMismatches: z.number().int(),
});

@ApiTags('health')
@Controller('health')
export class HealthController {
  @ZodApi({ summary: 'Liveness probe; no database access', response: healthSchema })
  @Public() @Get()
  check() {
    return { status: 'ok', brandHeaderMismatches: brandHeaderMismatches.sinceBoot };
  }
}
