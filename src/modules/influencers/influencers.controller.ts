import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodPipe } from '../../common/zod.js';
import { BrandRoles, BrandWorkspaceGuard } from '../brands/brand-workspace.guard.js';
import { filterCatalog } from './filters.js';
import { InfluencersService, searchSchema } from './influencers.service.js';

@ApiTags('brand')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Brand-Id', required: true })
@UseGuards(BrandWorkspaceGuard)
@Controller('v1/brand/influencers')
export class BrandInfluencersController {
  constructor(private readonly influencers: InfluencersService) {}

  @Get('filters')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  filters() {
    return filterCatalog();
  }

  @Post('search')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  search(@Req() req: any, @Body(new ZodPipe(searchSchema)) body: any) {
    return this.influencers.search(req.brand, body);
  }

  @Get(':id')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  detail(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.influencers.detail(req.brand, id);
  }
}

const profilePatch = z.object({
  displayName: z.string().min(1).optional(),
  city: z.string().optional(),
  bio: z.string().max(2000).optional(),
  categories: z.array(z.string().min(1)).max(10).optional(),
  contentProfile: z.array(z.string().min(1)).max(10).optional(),
  gender: z.enum(['MALE', 'FEMALE']).optional(),
  birthYear: z.number().int().min(1940).max(2010).optional(),
  isVisible: z.boolean().optional(),
});

@ApiTags('influencer')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('INFLUENCER')
@Controller('v1/influencer')
export class InfluencerMeController {
  constructor(private readonly influencers: InfluencersService) {}

  @Get('me')
  me(@Req() req: any) {
    return this.influencers.me(req.user.id);
  }

  @Patch('me')
  update(@Req() req: any, @Body(new ZodPipe(profilePatch)) body: any) {
    return this.influencers.updateMe(req.user.id, body);
  }
}
