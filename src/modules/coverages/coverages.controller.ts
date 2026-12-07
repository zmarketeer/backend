import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodPipe } from '../../common/zod.js';
import { BrandRoles, BrandWorkspaceGuard } from '../brands/brand-workspace.guard.js';
import { InfluencersService } from '../influencers/influencers.service.js';
import { CoveragesService, reviewSchema, submitSchema } from './coverages.service.js';

@ApiTags('brand')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Brand-Id', required: true })
@UseGuards(BrandWorkspaceGuard)
@Controller('v1/brand/coverages')
export class BrandCoveragesController {
  constructor(private readonly coverages: CoveragesService) {}

  @Get()
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  hub(@Req() req: any, @Query('status') status?: any) {
    return this.coverages.hub(req.brand, status);
  }

  @Patch(':id')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  review(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(reviewSchema)) body: any) {
    return this.coverages.review(req.brand, id, body);
  }
}

@ApiTags('influencer')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('INFLUENCER')
@Controller('v1/influencer')
export class InfluencerCoveragesController {
  constructor(
    private readonly coverages: CoveragesService,
    private readonly influencers: InfluencersService,
  ) {}

  @Post('invitations/:id/coverages')
  async submit(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(submitSchema)) body: any) {
    const me = await this.influencers.requireByUserId(req.user.id);
    return this.coverages.submit(me.id, id, body);
  }

  @Get('invitations/:id/coverages')
  async list(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    const me = await this.influencers.requireByUserId(req.user.id);
    return this.coverages.listForInvitation(me.id, id);
  }
}
