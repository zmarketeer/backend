import { Inject, Injectable } from '@nestjs/common';
import { SettingsService } from './settings.service.js';
import { and, desc, eq, gte, inArray, lte, notInArray, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';

import { DB, type Db } from '../../db/db.js';
import { schema } from '../../db/db.js';
import { currentClientIp, currentClientIpSource } from '../../common/request-context.js';
import { CRITICAL_ACTIONS, WARNING_ACTIONS, severityOf, type AuditSeverity } from './audit-severity.js';

/**
 * One page of the audit trail.
 *
 * The two audiences read the same table through different doors, and the difference is enforced here
 * rather than by the caller: a platform reader sees every row, and a brand reader sees only rows that
 * carry its own organization. That condition is part of the query, not a filter applied after it, so a
 * page's total counts only what the reader may see.
 */
export const auditQuerySchema = z.object({
  scope: z.enum(['BRAND', 'PLATFORM']).optional(),
  action: z.string().max(80).optional(),
  subjectKind: z.string().max(60).optional(),
  subjectId: z.string().uuid().optional(),
  actorUserId: z.string().uuid().optional(),
  // Instants, not days: a reviewer narrowing to "after the deploy" means the moment they name, and a
  // day boundary guessed in a zone nobody stated is how a row lands on the wrong side of a filter.
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  /**
   * How bad the row is, as the read path classifies it. The level is not a column - it is derived from `action`
   * by `severityOf` - so this filter is a predicate over the same two lists that function reads. Naming a level
   * the classification does not have is refused by the schema rather than answered with the whole trail.
   */
  severity: z.enum(['INFO', 'WARNING', 'CRITICAL']).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
});

export type AuditQuery = z.infer<typeof auditQuerySchema>;

/**
 * The same filters without the paging.
 *
 * An export that accepted a page would be the defect it was built to remove: the route writes every row, so
 * it must not declare two parameters it does not read. The document says what the operation takes, and a
 * client that sent pageSize to a route ignoring it would be told nothing.
 */
export const auditExportQuerySchema = auditQuerySchema.omit({ page: true, pageSize: true });
export type AuditExportQuery = z.infer<typeof auditExportQuerySchema>;

/**
 * One CSV cell.
 *
 * Quoted when it contains a comma, a quote or a newline, and prefixed with an apostrophe when it starts with
 * the characters a spreadsheet treats as a formula. The trail contains values a person typed, and an export
 * that executes one of them on open is a worse bug than the export being missing.
 */
function csvCell(value: string): string {
  const raw = String(value ?? '');
  const guarded = /^[=+\-@]/.test(raw) ? `'${raw}` : raw;
  return /[",\n\r]/.test(guarded) ? `"${guarded.replace(/"/g, '""')}"` : guarded;
}

/**
 * One row of the trail, written through one function so its shape cannot drift action by action.
 *
 * `from` and `to` are the subject's state before and after: a status, a role, a set of branches. They
 * are what makes the row answer "from what to what" without a reader having to know which writer wrote
 * it. A create has no `from` and a delete has no `to`, and both of those are meaningful.
 */
export type AuditEntry = {
  scope: 'PLATFORM' | 'BRAND';
  /** Required for BRAND, refused by the table's check constraint without it. */
  organizationId?: string | null;
  actorUserId?: string | null;
  actorKind?: 'USER' | 'SYSTEM';
  action: string;
  subjectKind: string;
  subjectId: string;
  from?: unknown;
  to?: unknown;
  metadata?: Record<string, unknown>;
};

/** Write one audit row. Pass the transaction when the change it records is inside one. */
export async function recordAudit(db: Db, entry: AuditEntry) {
  await db.insert(schema.auditEvents).values({
    scope: entry.scope,
    organizationId: entry.organizationId ?? null,
    actorUserId: entry.actorUserId ?? null,
    actorKind: entry.actorKind ?? (entry.actorUserId ? 'USER' : 'SYSTEM'),
    action: entry.action,
    subjectKind: entry.subjectKind,
    subjectId: entry.subjectId,
    fromValue: (entry.from ?? null) as never,
    toValue: (entry.to ?? null) as never,
    metadata: (entry.metadata ?? {}) as never,
    // Captured from the request being served, when there is one: a scheduled sweep has no caller, and a
    // null there is a fact about the row rather than a missing value.
    ipAddress: currentClientIp(),
    ipSource: currentClientIpSource(),
  });
}



/**
 * The conditions every read of the trail uses, in one place.
 *
 * `list`, the CSV export and the severity totals all answer questions about the same rows, and each of them used
 * to build this list by hand. Three copies of seven `if`s is how a file and the page it was exported from start
 * disagreeing about what a filter means - so a filter is added here or it is not added at all.
 *
 * The severity filter is the one exception, and it is the caller's choice: a breakdown of one level would be one
 * number, so the totals route asks for the other filters and classifies afterwards.
 */
function conditionsFor(query: Omit<AuditQuery, 'page' | 'pageSize' | 'severity'>, audience: { organizationId?: string }, severity?: AuditQuery['severity']): SQL[] {
  const conditions: SQL[] = [];
  if (audience.organizationId) conditions.push(eq(schema.auditEvents.organizationId, audience.organizationId));
  if (query.scope) conditions.push(eq(schema.auditEvents.scope, query.scope));
  if (query.action) conditions.push(eq(schema.auditEvents.action, query.action));
  if (query.subjectKind) conditions.push(eq(schema.auditEvents.subjectKind, query.subjectKind));
  if (query.subjectId) conditions.push(eq(schema.auditEvents.subjectId, query.subjectId));
  if (query.actorUserId) conditions.push(eq(schema.auditEvents.actorUserId, query.actorUserId));
  if (query.from) conditions.push(gte(schema.auditEvents.createdAt, new Date(query.from)));
  if (query.to) conditions.push(lte(schema.auditEvents.createdAt, new Date(query.to)));
  // The levels come from the classification itself, never retyped here: two copies of the lists is how a tile and
  // the rows under it start disagreeing the first time a new action code is classified.
  if (severity === 'CRITICAL') conditions.push(inArray(schema.auditEvents.action, [...CRITICAL_ACTIONS]));
  if (severity === 'WARNING') conditions.push(inArray(schema.auditEvents.action, [...WARNING_ACTIONS]));
  if (severity === 'INFO') conditions.push(notInArray(schema.auditEvents.action, [...CRITICAL_ACTIONS, ...WARNING_ACTIONS]));
  return conditions;
}

@Injectable()
export class AuditService {
  constructor(@Inject(DB) private readonly db: Db, private readonly settings: SettingsService) {}

  async list(query: AuditQuery, audience: { organizationId?: string }) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? (await this.settings.get('lists')).pageSize;
    const conditions = conditionsFor(query, audience, query.severity);
    const where = conditions.length > 0 ? and(...conditions) : undefined;

    // Newest first, and the id breaks a tie so two rows written in the same millisecond cannot swap
    // places between pages and hide one of themselves.
    const rows = await this.db
      .select({
        id: schema.auditEvents.id,
        scope: schema.auditEvents.scope,
        organizationId: schema.auditEvents.organizationId,
        actorKind: schema.auditEvents.actorKind,
        actorUserId: schema.auditEvents.actorUserId,
        action: schema.auditEvents.action,
        subjectKind: schema.auditEvents.subjectKind,
        subjectId: schema.auditEvents.subjectId,
        metadata: schema.auditEvents.metadata,
        from: schema.auditEvents.fromValue,
        to: schema.auditEvents.toValue,
        createdAt: schema.auditEvents.createdAt,
        ipAddress: schema.auditEvents.ipAddress,
        ipSource: schema.auditEvents.ipSource,
      })
      .from(schema.auditEvents)
      .where(where)
      .orderBy(desc(schema.auditEvents.createdAt), desc(schema.auditEvents.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize);
    const [{ count }] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.auditEvents)
      .where(where);
    // The level is computed here rather than stored: it is a judgement about the row, and a judgement that
    // improves should improve the whole trail, not only the rows written after it.
    return { items: rows.map((row) => ({ ...row, severity: severityOf(row.action) })), total: count, page, pageSize };
  }

  /**
   * How many rows the filters match at each level, in one query.
   *
   * This exists because the alternative is worse: a console tile that counts by downloading the trail as CSV pays
   * for the whole export on every page load, and a tile built from one page of rows is simply wrong. One grouped
   * read classifies in the same function the rows are classified by, so the tile and the list cannot disagree.
   *
   * The severity filter is ignored here rather than applied: a breakdown of one level is that level's count, which
   * the caller already has. Every other filter is honoured, so the numbers are the totals under what the screen has
   * narrowed to.
   */
  async severityTotals(query: AuditExportQuery, audience: { organizationId?: string }): Promise<Record<AuditSeverity, number> & { total: number }> {
    const conditions = conditionsFor(query, audience);
    const where = conditions.length > 0 ? and(...conditions) : undefined;
    const rows = await this.db
      .select({ action: schema.auditEvents.action, count: sql<number>`count(*)::int` })
      .from(schema.auditEvents)
      .where(where)
      .groupBy(schema.auditEvents.action);
    const totals: Record<AuditSeverity, number> = { INFO: 0, WARNING: 0, CRITICAL: 0 };
    for (const row of rows) totals[severityOf(row.action)] += row.count;
    return { ...totals, total: totals.INFO + totals.WARNING + totals.CRITICAL };
  }

  /**
   * How many rows each action has, under the same filters as the list.
   *
   * The console's trail screen draws tiles that count a subset of actions - the sensitive money actions, the
   * permission and state changes - and it has no honest way to draw them from a page of rows: a tile built from
   * one page is a tile that changes when the page does. Counting by action once answers every tile the design
   * asks for, including the ones it has not drawn yet, so this returns the whole breakdown rather than two
   * named numbers that the next frame would outgrow.
   *
   * The severity is answered beside each action because the console colours the rows by it, and the level is
   * derived from the action rather than stored - so it belongs to this read, in the same function the list uses.
   */
  async actionTotals(query: AuditExportQuery, audience: { organizationId?: string }): Promise<{ items: { action: string; severity: AuditSeverity; count: number }[]; total: number }> {
    const conditions = conditionsFor(query, audience);
    const where = conditions.length > 0 ? and(...conditions) : undefined;
    const rows = await this.db
      .select({ action: schema.auditEvents.action, count: sql<number>`count(*)::int` })
      .from(schema.auditEvents)
      .where(where)
      .groupBy(schema.auditEvents.action)
      .orderBy(sql`count(*) desc`, schema.auditEvents.action);
    const items = rows.map((row) => ({ action: row.action, severity: severityOf(row.action), count: row.count }));
    return { items, total: items.reduce((sum, row) => sum + row.count, 0) };
  }

  /**
   * Every row the filters match, as CSV - the whole trail, not a page of it.
   *
   * The console used to build this from the rows it had already loaded, which meant an export silently
   * contained one page. On a screen whose value is that the trail is complete, that is worse than a button
   * that does nothing. The same conditions are used here as in `list`, so the file and the page cannot
   * disagree about what the filters mean; the difference is only that nothing limits the rows.
   */
  async exportCsv(query: AuditExportQuery, audience: { organizationId?: string }): Promise<{ csv: string; rows: number }> {
    const conditions = conditionsFor(query, audience, query.severity);
    const where = conditions.length > 0 ? and(...conditions) : undefined;
    const rows = await this.db
      .select()
      .from(schema.auditEvents)
      .where(where)
      .orderBy(desc(schema.auditEvents.createdAt), desc(schema.auditEvents.id));

    const header = ['createdAt', 'scope', 'action', 'severity', 'actorKind', 'actorUserId', 'subjectKind', 'subjectId', 'ipAddress', 'ipSource', 'organizationId', 'from', 'to', 'metadata'];
    const lines = [header.join(',')];
    for (const row of rows) {
      lines.push(
        [
          row.createdAt.toISOString(),
          row.scope,
          row.action,
          severityOf(row.action),
          row.actorKind,
          row.actorUserId ?? '',
          row.subjectKind,
          row.subjectId,
          row.ipAddress ?? '',
          row.ipSource ?? '',
          row.organizationId ?? '',
          row.fromValue === null ? '' : JSON.stringify(row.fromValue),
          row.toValue === null ? '' : JSON.stringify(row.toValue),
          JSON.stringify(row.metadata ?? {}),
        ]
          .map(csvCell)
          .join(','),
      );
    }
    return { csv: `${lines.join('\n')}\n`, rows: rows.length };
  }

  /** The organization a brand's rows are read under: its own, never a value the caller supplies. */
  async organizationOfBrand(brandId: string): Promise<string | undefined> {
    const [brand] = await this.db
      .select({ organizationId: schema.brands.organizationId })
      .from(schema.brands)
      .where(eq(schema.brands.id, brandId));
    return brand?.organizationId;
  }
}
