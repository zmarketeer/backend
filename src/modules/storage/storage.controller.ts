import { Body, Controller, Get, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodPipe } from '../../common/zod.js';
import { BrandRoles, BrandWorkspaceGuard } from '../brands/brand-workspace.guard.js';
import { StorageService } from './storage.service.js';

const uploadSchema = z.object({
  fileName: z.string().min(1),
  contentType: z.enum(['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/quicktime']),
});

@ApiTags('brand')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Brand-Id', required: true })
@UseGuards(BrandWorkspaceGuard)
@Controller('v1/brand/uploads')
export class StorageController {
  constructor(private readonly storage: StorageService) {}

  @Post('presign')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  presign(@Req() req: any, @Body(new ZodPipe(uploadSchema)) body: any) {
    return this.storage.upload(req.brand.brandId, body);
  }

  @Get('download')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  download(@Query('key') key: string) {
    return this.storage.download(key);
  }
}
