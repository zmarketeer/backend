import { Body, Controller, Get, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { BrandRoles, BrandWorkspaceGuard } from '../brands/brand-workspace.guard.js';
import { StorageService } from './storage.service.js';

const presignedSchema = z.object({
  url: z.string(),
  key: z.string(),
  method: z.string(),
  expiresAt: z.number().int(),
});

const downloadSchema = presignedSchema.extend({ public: z.boolean() });

const uploadSchema = z.object({
  fileName: z.string().min(1),
  contentType: z.enum(['image/jpeg', 'image/png', 'image/webp', 'application/pdf', 'video/mp4', 'video/quicktime']),
});

@ApiTags('brand')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Brand-Id', required: true })
@UseGuards(BrandWorkspaceGuard)
@Controller('v1/brand/uploads')
export class StorageController {
  constructor(private readonly storage: StorageService) {}

  @ZodApi({ summary: 'A presigned PUT for coverage media', body: uploadSchema, response: presignedSchema })
  @Post('presign')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  presign(@Req() req: any, @Body(new ZodPipe(uploadSchema)) body: any) {
    return this.storage.upload(req.brand.brandId, body);
  }

  @ZodApi({
    summary: 'A URL a screen can render for one of this brand’s stored objects',
    query: z.object({ key: z.string().min(1) }),
    response: downloadSchema,
  })
  @Get('download')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  download(@Req() req: any, @Query('key') key: string) {
    return this.storage.downloadForBrand(req.brand.brandId, key);
  }
}
