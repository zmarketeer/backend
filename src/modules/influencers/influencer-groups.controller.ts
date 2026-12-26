import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { BrandRoles, BrandWorkspaceGuard, MARKETING_ROLES } from '../brands/brand-workspace.guard.js';
import {
  InfluencerGroupsService,
  createGroupSchema,
  groupCampaignSchema,
  groupDetailSchema,
  groupMembersSchema,
  groupListSummarySchema,
  groupSummarySchema,
  pageQuerySchema,
  renameGroupSchema,
} from './influencer-groups.service.js';

@ApiTags('brand')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Brand-Id', required: false, description: 'Optional restatement of the brand the session is signed in to; the token decides' })
@UseGuards(BrandWorkspaceGuard)
@Controller('v1/brand/influencer-groups')
export class BrandInfluencerGroupsController {
  constructor(private readonly groups: InfluencerGroupsService) {}

  @ZodApi({
    summary: 'The groups this brand has saved, newest first',
    query: pageQuerySchema,
    response: z.object({
      groups: z.array(groupSummarySchema),
      total: z.number().int(),
      page: z.number().int(),
      pageSize: z.number().int(),
      // The KPI row above the list, over every group the brand has rather than the page on screen.
      summary: groupListSummarySchema,
    }),
  })
  @Get()
  @BrandRoles(...MARKETING_ROLES)
  list(@Req() req: any, @Query(new ZodPipe(pageQuerySchema)) query: { page: number; pageSize: number }) {
    return this.groups.list(req.brand.brandId, query.page, query.pageSize);
  }

  @ZodApi({ summary: 'Save a group, optionally with its first members', body: createGroupSchema, response: groupDetailSchema })
  @Post()
  @BrandRoles(...MARKETING_ROLES)
  create(@Req() req: any, @Body(new ZodPipe(createGroupSchema)) body: { name: string; influencerIds?: string[] }) {
    return this.groups.create(req.brand.brandId, req.user?.id ?? null, body);
  }

  @ZodApi({ summary: 'One group and its members', query: pageQuerySchema, response: groupDetailSchema })
  @Get(':id')
  @BrandRoles(...MARKETING_ROLES)
  detail(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Query(new ZodPipe(pageQuerySchema)) query: { page: number; pageSize: number },
  ) {
    return this.groups.detail(req.brand.brandId, id, query.page, query.pageSize);
  }

  @ZodApi({
    summary: 'The campaigns this group has been part of, newest first',
    query: pageQuerySchema,
    response: z.object({
      campaigns: z.array(groupCampaignSchema),
      total: z.number().int(),
      page: z.number().int(),
      pageSize: z.number().int(),
    }),
  })
  @Get(':id/campaigns')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  campaigns(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Query(new ZodPipe(pageQuerySchema)) query: { page: number; pageSize: number },
  ) {
    return this.groups.campaignHistory(req.brand.brandId, id, query.page, query.pageSize);
  }

  @ZodApi({ summary: 'Rename a group', body: renameGroupSchema, response: groupSummarySchema })
  @Patch(':id')
  @BrandRoles(...MARKETING_ROLES)
  rename(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(renameGroupSchema)) body: { name: string }) {
    return this.groups.rename(req.brand.brandId, id, body.name);
  }

  @HttpCode(200)
  @ZodApi({
    summary: 'Add members to a group',
    body: groupMembersSchema,
    response: z.object({ added: z.number().int(), alreadyIn: z.number().int() }),
  })
  @Post(':id/members')
  @BrandRoles(...MARKETING_ROLES)
  addMembers(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(groupMembersSchema)) body: { influencerIds: string[] }) {
    return this.groups.addMembers(req.brand.brandId, id, body.influencerIds);
  }

  @HttpCode(200)
  @ZodApi({
    summary: 'Take members out of a group',
    body: groupMembersSchema,
    response: z.object({ removed: z.number().int() }),
  })
  @Post(':id/members/remove')
  @BrandRoles(...MARKETING_ROLES)
  removeMembers(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(groupMembersSchema)) body: { influencerIds: string[] }) {
    return this.groups.removeMembers(req.brand.brandId, id, body.influencerIds);
  }

  @ZodApi({ summary: 'Delete a group. Invitations already sent from it are untouched.', response: z.object({ deleted: z.boolean() }) })
  @Delete(':id')
  @BrandRoles(...MARKETING_ROLES)
  remove(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.groups.remove(req.brand.brandId, id);
  }
}
