import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { Public } from '../auth/jwt-auth.guard.js';
import { brandScopeCounters } from '../brands/brand-workspace.guard.js';

const healthSchema = z.object({
  status: z.literal('ok'),
  // Kept for readers that already watch it: a client that names a brand its token does not claim,
  // counted since this process started. It is no longer the headline, because it can only move when a
  // client sends the header and the portal stopped sending it on 14 Dec.
  brandHeaderMismatches: z.number().int(),
  // What the brand guard actually saw. `noClaim` is the number that would have shown a deployment
  // refusing every brand-scoped request: it counts requests that arrived with no brand in the token,
  // whether they were then answered from a single membership or refused.
  brandScope: z.object({
    noClaim: z.number().int(),
    resolvedFromMembership: z.number().int(),
    refusedNoMembership: z.number().int(),
    refusedAmbiguous: z.number().int(),
  }),
});

@ApiTags('health')
@Controller('health')
export class HealthController {
  @ZodApi({ summary: 'Liveness probe; no database access', response: healthSchema })
  @Public() @Get()
  check() {
    return {
      status: 'ok',
      brandHeaderMismatches: brandScopeCounters.headerMismatches,
      brandScope: {
        noClaim: brandScopeCounters.noClaim,
        resolvedFromMembership: brandScopeCounters.resolvedFromMembership,
        refusedNoMembership: brandScopeCounters.refusedNoMembership,
        refusedAmbiguous: brandScopeCounters.refusedAmbiguous,
      },
    };
  }
}
