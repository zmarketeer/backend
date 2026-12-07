import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodPipe } from '../../common/zod.js';
import { AllowBranchStaff, BrandRoles, BrandWorkspaceGuard } from '../brands/brand-workspace.guard.js';
import { CampaignsService, createCampaignSchema, inviteSchema, updateCampaignSchema } from './campaigns.service.js';
import type { CampaignStatusValue } from './state.js';

const transitionSchema = z.object({ status: z.enum(['ACTIVE', 'PAUSED', 'COMPLETED', 'CANCELED']) });

@ApiTags('brand')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Brand-Id', required: true })
@UseGuards(BrandWorkspaceGuard)
@Controller('v1/brand/campaigns')
export class CampaignsController {
  constructor(private readonly campaigns: CampaignsService) {}

  @Get()
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  list(@Req() req: any, @Query('status') status?: CampaignStatusValue) {
    return this.campaigns.list(req.brand, status);
  }

  @Post()
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  create(@Req() req: any, @Body(new ZodPipe(createCampaignSchema)) body: any) {
    return this.campaigns.create(req.brand, body);
  }

  @Get(':id')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  detail(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.campaigns.detail(req.brand, id);
  }

  @Patch(':id')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  update(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(updateCampaignSchema)) body: any) {
    return this.campaigns.update(req.brand, id, body);
  }

  @Post(':id/status')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  transition(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(transitionSchema)) body: any) {
    return this.campaigns.transition(req.brand, id, body.status);
  }

  @Post(':id/invitations')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  invite(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(inviteSchema)) body: any) {
    return this.campaigns.invite(req.brand, id, body);
  }
}

@ApiTags('brand')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Brand-Id', required: true })
@UseGuards(BrandWorkspaceGuard)
@Controller('v1/brand')
export class BranchOpsController {
  constructor(private readonly campaigns: CampaignsService) {}

  @Post('checkin')
  @AllowBranchStaff()
  checkIn(@Req() req: any, @Body(new ZodPipe(z.object({ token: z.string().min(8) }))) body: any) {
    return this.campaigns.checkIn(req.brand, body.token);
  }

  @Post('coupons/redeem')
  @AllowBranchStaff()
  redeem(@Req() req: any, @Body(new ZodPipe(z.object({ code: z.string().min(2) }))) body: any) {
    return this.campaigns.redeemCoupon(req.brand, body.code);
  }
}
