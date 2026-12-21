import { Controller, Get, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';

import { Roles, RolesGuard } from '../../common/roles.guard.js';
import { ZodApi } from '../../common/openapi.js';
import { ZodPipe } from '../../common/zod.js';
import { dateKeyInOperatingZone } from '../../common/local-day.js';
import { BrandRoles, BrandWorkspaceGuard } from '../brands/brand-workspace.guard.js';
import { AuditService, auditExportQuerySchema, auditQuerySchema } from './audit.service.js';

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
  /**
   * The address the request came from. Null on every row written before this was captured - the fact was
   * never recorded, so it is not guessed, and a screen should draw those as "not recorded".
   */
  ipAddress: z.string().nullable(),
  /**
   * Where that address came from. CF_HEADER and FORWARDED are headers, so they say what the edge reported;
   * SOCKET is the only one a caller cannot set, and behind the proxy it identifies the proxy. Null when the
   * address is null.
   */
  ipSource: z.enum(['CF_HEADER', 'FORWARDED', 'SOCKET']).nullable(),
  /**
   * How bad the row is, derived from `action` at read time rather than stored on the row. The console does
   * not keep its own copy: two copies of a classification is how a screen and its API start disagreeing
   * about which rows are the security ones.
   */
  severity: z.enum(['INFO', 'WARNING', 'CRITICAL']),
});

const severityTotalsSchema = z.object({
  INFO: z.number().int(),
  WARNING: z.number().int(),
  CRITICAL: z.number().int(),
  total: z.number().int(),
});

/**
 * The counts the console's tiles read, by action.
 *
 * A breakdown rather than two named numbers: the design draws a tile for sensitive money actions and one for
 * permission and state changes, and the next frame adds a third. Naming the actions here would put the design
 * in the schema; the severity travels beside each row so the tile can colour without a second call.
 */
const actionTotalsSchema = z.object({
  items: z.array(z.object({ action: z.string(), severity: z.enum(['INFO', 'WARNING', 'CRITICAL']), count: z.number().int() })),
  total: z.number().int(),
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
  list(@Query(new ZodPipe(auditQuerySchema)) query: z.infer<typeof auditQuerySchema>) {
    return this.audit.list(query, {});
  }

  @ZodApi({
    summary: 'How many rows the filters match at each severity, in one call',
    query: auditExportQuerySchema,
    response: severityTotalsSchema,
  })
  @Get('severity-totals')
  severityTotals(@Query(new ZodPipe(auditExportQuerySchema)) query: z.infer<typeof auditExportQuerySchema>) {
    return this.audit.severityTotals(query, {});
  }

  @ZodApi({
    summary: 'How many rows each action has, under the same filters as the list',
    query: auditExportQuerySchema,
    response: actionTotalsSchema,
  })
  @Get('counts')
  actionTotals(@Query(new ZodPipe(auditExportQuerySchema)) query: z.infer<typeof auditExportQuerySchema>) {
    return this.audit.actionTotals(query, {});
  }

  @ZodApi({
    summary: 'Every row matching the list filters, as a CSV file',
    query: auditExportQuerySchema,
    response: z.string(),
    produces: 'text/csv',
  })
  @Get('export')
  async export(
    @Query(new ZodPipe(auditExportQuerySchema)) query: z.infer<typeof auditExportQuerySchema>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { csv, rows } = await this.audit.exportCsv(query, {});
    // The count travels in a header so the console can say how many rows the file holds without parsing it,
    // and so a wrong-looking file can be told apart from a filter that matched nothing.
    res.setHeader('X-Audit-Rows', String(rows));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="audit-trail-${dateKeyInOperatingZone(new Date())}.csv"`);
    return csv;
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
  async list(@Req() req: any, @Query(new ZodPipe(auditQuerySchema)) query: z.infer<typeof auditQuerySchema>) {
    const organizationId = await this.audit.organizationOfBrand(req.brand.brandId);
    return this.audit.list(query, { organizationId });
  }
}
