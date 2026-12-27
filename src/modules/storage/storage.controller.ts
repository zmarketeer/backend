import { BadRequestException, Controller, Get, Post, Query, Req, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodApi } from '../../common/openapi.js';
import { BrandRoles, BrandWorkspaceGuard, MARKETING_AND_FINANCE_ROLES, MARKETING_ROLES } from '../brands/brand-workspace.guard.js';
import { StorageService, BRAND_UPLOAD_AREAS, UPLOAD_BODY_CEILING_BYTES, type BrandUploadArea } from './storage.service.js';

const presignedSchema = z.object({
  url: z.string(),
  key: z.string(),
  method: z.string(),
  expiresAt: z.number().int(),
});

const downloadSchema = presignedSchema.extend({ public: z.boolean() });

@ApiTags('brand')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Brand-Id', required: false, description: 'Optional restatement of the brand the session is signed in to; the token decides' })
@UseGuards(BrandWorkspaceGuard)
@Controller('v1/brand/uploads')
export class StorageController {
  constructor(private readonly storage: StorageService) {}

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
    query: z.object({
      // "coverage" unless the caller says otherwise, so every existing caller keeps the key it had. The list is the
      // service's own, not a second copy: a published enum that omitted an area the route accepts is a document
      // that tells every client built from it that a receipt upload is impossible.
      area: z.enum(BRAND_UPLOAD_AREAS as [BrandUploadArea, ...BrandUploadArea[]]).optional(),
    }),
    response: z.object({ key: z.string(), url: z.string().nullable(), bytes: z.number().int() }),
  })
  @Post('object')
  // Both roles, because one route carries two jobs: a coverage photo is marketing's and a transfer receipt is
  // finance's. Guarding it for marketing alone left a finance manager able to submit a top-up and unable to attach
  // the receipt it cannot be confirmed without - a form that fails at its second step.
  @BrandRoles(...MARKETING_AND_FINANCE_ROLES)
    // The body guard is the schema's ceiling, not the current setting: multer's limit is fixed when the
  // route is built, and a guard set to today's 25 MB would refuse a limit an operator raised to 40.
  // The setting itself is enforced inside the service, with the sentence that names the current number.
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: UPLOAD_BODY_CEILING_BYTES } }))
  putObject(@Req() req: any, @UploadedFile() file: any, @Query('area') area?: string) {
    if (!file?.buffer?.length) throw new BadRequestException('No file was sent in the "file" field');
    // The query is a closed list; anything else is a caller error rather than a key prefix nobody reads.
    if (area !== undefined && !BRAND_UPLOAD_AREAS.includes(area as BrandUploadArea)) {
      throw new BadRequestException(`Unknown upload area: ${area}`);
    }
    return this.storage.putForBrand(
      req.brand.brandId,
      {
        fileName: String(file.originalname ?? 'upload'),
        contentType: String(file.mimetype ?? 'application/octet-stream'),
        bytes: file.buffer,
      },
      'private',
      (area ?? 'coverage') as BrandUploadArea,
    );
  }

  @ZodApi({
    summary: 'A URL a screen can render for one of this brand’s stored objects',
    query: z.object({ key: z.string().min(1) }),
    response: downloadSchema,
  })
  @Get('download')
  @BrandRoles(...MARKETING_ROLES)
  download(@Req() req: any, @Query('key') key: string) {
    return this.storage.downloadForBrand(req.brand.brandId, key);
  }
}
