import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Put, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { ZodPipe } from '../../common/zod.js';
import { BrandRoles, BrandWorkspaceGuard } from './brand-workspace.guard.js';
import { BrandsService, createBranchSchema, updateBranchSchema, workingHoursSchema } from './brands.service.js';

@ApiTags('brand')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Brand-Id', required: true })
@UseGuards(BrandWorkspaceGuard)
@Controller('v1/brand')
export class BrandsController {
  constructor(private readonly brands: BrandsService) {}

  @Get('branches')
  list(@Req() req: any) {
    return this.brands.listBranches(req.brand);
  }

  @Post('branches')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  create(@Req() req: any, @Body(new ZodPipe(createBranchSchema)) body: any) {
    return this.brands.createBranch(req.brand, body);
  }

  @Patch('branches/:id')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  update(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(updateBranchSchema)) body: any) {
    return this.brands.updateBranch(req.brand, id, body);
  }

  @Put('branches/:id/working-hours')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  hours(@Req() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(workingHoursSchema)) body: any) {
    return this.brands.setWorkingHours(req.brand, id, body);
  }

  @Get('stats')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  stats(@Req() req: any) {
    return this.brands.stats(req.brand);
  }

  @Get('budget-by-currency')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  budget(@Req() req: any) {
    return this.brands.budgetByCurrency(req.brand);
  }
}

@ApiTags('me')
@ApiBearerAuth()
@Controller('v1/me')
export class MeController {
  constructor(private readonly brands: BrandsService) {}

  /** Workspace switcher data: every brand the caller can open, with its role and currencies. */
  @Get('brands')
  brandsForUser(@Req() req: any) {
    return this.brands.listMyBrands(req.user.id);
  }
}
