import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { Public } from '../auth/jwt-auth.guard.js';
import { brandScopeCounters, branchScopeCounters } from '../brands/brand-workspace.guard.js';
import { buildCommit } from '../../common/build.js';

const healthSchema = z.object({
  status: z.literal('ok'),
  // The commit this process was built from, in the body as well as the X-Build-Commit header.
  //
  // The header was the only place it lived, and that cost two lanes an argument: one read the body, found no
  // commit, and concluded the API could not prove its deploy. A proof that only works for a reader who knows to
  // look at a header is not a proof anyone else can use, and the next person to read it may be half asleep. The
  // header stays exactly as it is, so nothing that already reads it breaks.
  commit: z.string(),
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
  // The same measurement for branch staff: a request that arrived with a brand and no branch. `brandNoBranch`
  // is the headline; the rest say what became of those requests.
  branchScope: z.object({
    brandNoBranch: z.number().int(),
    resolvedFromMembership: z.number().int(),
    refusedChoiceRequired: z.number().int(),
    refusedNotAssigned: z.number().int(),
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
      commit: buildCommit(),
      brandHeaderMismatches: brandScopeCounters.headerMismatches,
      brandScope: {
        noClaim: brandScopeCounters.noClaim,
        resolvedFromMembership: brandScopeCounters.resolvedFromMembership,
        refusedNoMembership: brandScopeCounters.refusedNoMembership,
        refusedAmbiguous: brandScopeCounters.refusedAmbiguous,
      },
      branchScope: {
        brandNoBranch: branchScopeCounters.brandNoBranch,
        resolvedFromMembership: branchScopeCounters.resolvedFromMembership,
        refusedChoiceRequired: branchScopeCounters.refusedChoiceRequired,
        refusedNotAssigned: branchScopeCounters.refusedNotAssigned,
      },
    };
  }
}
