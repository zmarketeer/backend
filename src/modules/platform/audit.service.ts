import { Inject, Injectable } from '@nestjs/common';
import { SettingsService } from './settings.service.js';
import { and, desc, eq, gte, lte, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';

import { DB, type Db } from '../../db/db.js';
import { schema } from '../../db/db.js';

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
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
});

export type AuditQuery = z.infer<typeof auditQuerySchema>;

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
  });
}



@Injectable()
export class AuditService {
  constructor(@Inject(DB) private readonly db: Db, private readonly settings: SettingsService) {}

  async list(query: AuditQuery, audience: { organizationId?: string }) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? (await this.settings.get('lists')).pageSize;
    const conditions: SQL[] = [];
    if (audience.organizationId) conditions.push(eq(schema.auditEvents.organizationId, audience.organizationId));
    if (query.scope) conditions.push(eq(schema.auditEvents.scope, query.scope));
    if (query.action) conditions.push(eq(schema.auditEvents.action, query.action));
    if (query.subjectKind) conditions.push(eq(schema.auditEvents.subjectKind, query.subjectKind));
    if (query.subjectId) conditions.push(eq(schema.auditEvents.subjectId, query.subjectId));
    if (query.actorUserId) conditions.push(eq(schema.auditEvents.actorUserId, query.actorUserId));
    if (query.from) conditions.push(gte(schema.auditEvents.createdAt, new Date(query.from)));
    if (query.to) conditions.push(lte(schema.auditEvents.createdAt, new Date(query.to)));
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
    return { items: rows, total: count, page, pageSize };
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
