import { Controller, Get, Param, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import type { Response } from 'express';
import { Public } from '../auth/jwt-auth.guard.js';
import { CampaignsService } from './campaigns.service.js';

@ApiTags('public')
@Controller('v1/track')
export class TrackingController {
  constructor(private readonly campaigns: CampaignsService) {}

  /** Counts the click, then forwards to the campaign landing page (or answers with the target when none is set). */
  @ZodApi({
    summary: 'Count the click and forward to the landing page',
    response: z.object({ ok: z.literal(true), landingUrl: z.string().nullable() }),
    status: 200,
  })
  @Public() @Get(':code')
  async track(@Param('code') code: string, @Res() res: Response) {
    const { landingUrl } = await this.campaigns.track(code);
    if (landingUrl) return res.redirect(302, landingUrl);
    return res.status(200).json({ ok: true, landingUrl: null });
  }
}
