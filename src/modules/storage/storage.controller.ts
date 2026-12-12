import { BadRequestException, Body, Controller, Get, Post, Query, Req, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { BrandRoles, BrandWorkspaceGuard } from '../brands/brand-workspace.guard.js';
import { StorageService, UPLOAD_BODY_CEILING_BYTES } from './storage.service.js';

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

  /**
   * Deprecated for browser use: kept until the portal stops calling it.
   *
   * A presigned PUT is written from wherever the URL is used, so a browser needs a CORS rule on the
   * bucket - a setting outside this repository, outside every test, and outside the console, whose
   * failure appears only as an unexplained failed upload. `POST /v1/brand/uploads/object` needs none of
   * that: the API holds the credential and writes the bytes, and its ceiling is a setting.
   *
   * Order of removal, so nothing breaks: the portal switches to `/object` first, then this route goes.
   */
  @ZodApi({
    summary: 'Deprecated: a presigned PUT for coverage media, kept until the portal moves to /object',
    body: uploadSchema,
    response: presignedSchema,
  })
  @Post('presign')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
  presign(@Req() req: any, @Body(new ZodPipe(uploadSchema)) body: any) {
    return this.storage.upload(req.brand.brandId, body);
  }

  /**
   * The file itself, posted here and written by the server.
   *
   * This is the path a browser uses now: it talks to the API, which holds the object credential, and
   * no bucket CORS rule is needed because nothing is written from the browser. The multipart body is
   * declared in the document as a binary `file` field, which is what a caller has to send.
   */
  @ZodApi({
    summary: 'Upload a coverage file; the server writes it to object storage',
    multipart: { field: 'file' },
    response: z.object({ key: z.string(), url: z.string().nullable(), bytes: z.number().int() }),
  })
  @Post('object')
  @BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
    // The body guard is the schema's ceiling, not the current setting: multer's limit is fixed when the
  // route is built, and a guard set to today's 25 MB would refuse a limit an operator raised to 40.
  // The setting itself is enforced inside the service, with the sentence that names the current number.
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: UPLOAD_BODY_CEILING_BYTES } }))
  putObject(@Req() req: any, @UploadedFile() file: any) {
    if (!file?.buffer?.length) throw new BadRequestException('No file was sent in the "file" field');
    return this.storage.putForBrand(req.brand.brandId, {
      fileName: String(file.originalname ?? 'upload'),
      contentType: String(file.mimetype ?? 'application/octet-stream'),
      bytes: file.buffer,
    });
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
