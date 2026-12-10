import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';

import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodApi } from '../../common/openapi.js';
import { BrandRoles, BrandWorkspaceGuard } from '../brands/brand-workspace.guard.js';
import { AuditService, auditQuerySchema } from './audit.service.js';

const auditRowSchema = z.object({
  id: z.string().uuid(),
  scope: z.string(),
  organizationId: z.string().uuid().nullable(),
  actorKind: z.string(),
  actorUserId: z.string().uuid().nullable(),
  action: z.string(),
  subjectKind: z.string(),
  subjectId: z.string().uuid(),
  metadata: z.record(z.string(), z.unknown()),
  // The subject's state before and after, exactly as the writer stored it. These are on the wire: the
  // service selects them and nothing serializes this object, so leaving them out of this schema made
  // the published document wrong, not the response. A create has no `from` and a delete has no `to`,
  // and null there is the meaning rather than a missing value.
  from: z.record(z.string(), z.unknown()).nullable(),
  to: z.record(z.string(), z.unknown()).nullable(),
  createdAt: z.coerce.date(),
});

const auditPageSchema = z.object({
  items: z.array(auditRowSchema),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});

/** The platform's own record: every row, whatever scope wrote it. */
@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles('PLATFORM_ADMIN')
@Controller('v1/admin/audit-events')
export class AdminAuditController {
  constructor(private readonly audit: AuditService) {}

  @ZodApi({
    summary: 'One page of the audit trail, newest first',
    query: auditQuerySchema,
    response: auditPageSchema,
  })
  @Get()
  list(@Query() query: Record<string, string>) {
    return this.audit.list(auditQuerySchema.parse(query), {});
  }
}

/**
 * The same trail read by a brand. The organization comes from the brand the session is acting in, never
 * from the query, so a brand cannot ask for another brand's rows by naming an id.
 */
@ApiTags('brands')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Brand-Id', required: false })
@UseGuards(BrandWorkspaceGuard)
@BrandRoles('ORG_OWNER', 'BRAND_MANAGER')
@Controller('v1/brand/audit-events')
export class BrandAuditController {
  constructor(private readonly audit: AuditService) {}

  @ZodApi({
    summary: 'One page of this brand\'s audit trail, newest first',
    query: auditQuerySchema,
    response: auditPageSchema,
  })
  @Get()
  async list(@Req() req: any, @Query() query: Record<string, string>) {
    const organizationId = await this.audit.organizationOfBrand(req.brand.brandId);
    return this.audit.list(auditQuerySchema.parse(query), { organizationId });
  }
}
