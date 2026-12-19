import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { BrandRoles, BrandWorkspaceGuard } from '../brands/brand-workspace.guard.js';
import { SavedFiltersService, createSavedFilterSchema, savedFilterSchema } from './saved-filters.service.js';

/**
 * The discovery screen's saved filters: the bar that lets a brand keep a filter it just built.
 *
 * Three routes and no more, because that is the whole of what the screen does with them: list them,
 * save the current one, remove one. There is no update - a saved filter is a name and the conditions
 * under it, and changing either is saving a new one.
 */
@ApiTags('brand')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Brand-Id', required: false, description: 'Optional restatement of the brand the session is signed in to; the token decides' })
@UseGuards(BrandWorkspaceGuard)
@Controller('v1/brand/saved-filters')
export class BrandSavedFiltersController {
  constructor(private readonly filters: SavedFiltersService) {}

  @ZodApi({
    summary: 'The saved filters this brand holds, oldest first',
    response: z.object({ filters: z.array(savedFilterSchema), total: z.number().int() }),
  })
  @Get()
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  list(@Req() req: any) {
    return this.filters.list(req.brand);
  }

  @ZodApi({
    summary: 'Save the filter the screen is showing',
    body: createSavedFilterSchema,
    response: savedFilterSchema,
  })
  @Post()
  @HttpCode(201)
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  create(@Req() req: any, @Body(new ZodPipe(createSavedFilterSchema)) body: { name: string; params: Record<string, string> }) {
    return this.filters.create(req.brand, body);
  }

  @ZodApi({
    summary: 'Remove a saved filter',
    response: z.object({ id: z.string().uuid(), deleted: z.boolean() }),
  })
  @Delete(':id')
  @HttpCode(200)
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  remove(@Req() req: any, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.filters.remove(req.brand, id);
  }
}
