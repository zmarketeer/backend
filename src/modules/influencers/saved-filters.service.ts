import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { DB, schema, type Db } from '../../db/db.js';
import type { BrandContext } from '../../common/auth.types.js';

/**
 * The keys a discovery address can carry, and the only keys a saved filter may hold.
 *
 * A saved filter is the screen's own address, stored so the screen can rebuild it. Whitelisting the keys
 * is what keeps that honest: the API refuses to keep a field it does not know, so a saved filter can
 * never carry something a later screen reads as a filter and the API has never heard of.
 */
export const SAVED_FILTER_KEYS = [
  'q',
  'platform',
  'verified',
  'country',
  'city',
  'category',
  'license',
  'minFollowers',
  'maxFollowers',
  'minEngagement',
  'maxEngagement',
  // The rail's demographics section. `gender` and `age` are filter fields the search endpoint has always
  // accepted (`MALE`/`FEMALE`, and an age derived from the birth year); the screen did not draw them, so
  // no address carried them and a saved filter could not hold them.
  'gender',
  'minAge',
  'maxAge',
  'match',
] as const;

const paramValue = z.string().trim().max(200);

export const savedFilterParamsSchema = z
  .record(z.string(), paramValue)
  // Zod 4 reads a record keyed by an enum as *every* key required, which is the opposite of what a filter
  // is; the keys are checked here instead, one by one, and an unknown one is named in the refusal.
  .superRefine((params, ctx) => {
    for (const key of Object.keys(params)) {
      if (!(SAVED_FILTER_KEYS as readonly string[]).includes(key)) {
        ctx.addIssue({ code: 'custom', path: [key], message: `${key} is not a discovery filter.` });
      }
    }
    if (Object.keys(params).length === 0) {
      ctx.addIssue({ code: 'custom', message: 'A saved filter needs at least one condition.' });
    }
  });

export const createSavedFilterSchema = z.object({
  // Trimmed and capped like a group name: it is what the brand types and what it will read in a list.
  name: z.string().trim().min(1).max(80),
  params: savedFilterParamsSchema,
});

export const savedFilterSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  params: z.record(z.string(), z.string()),
  createdAt: z.string(),
});

@Injectable()
export class SavedFiltersService {
  constructor(@Inject(DB) private readonly db: Db) {}

  /** This brand's saved filters, oldest first: the bar reads in the order they were made. */
  async list(ctx: BrandContext) {
    const rows = await this.db
      .select()
      .from(schema.savedFilters)
      .where(eq(schema.savedFilters.brandId, ctx.brandId))
      .orderBy(asc(schema.savedFilters.createdAt));
    return { filters: rows.map(toSummary), total: rows.length };
  }

  async create(ctx: BrandContext, input: { name: string; params: Record<string, string> }) {
    const nameKey = input.name.trim().toLowerCase();
    const [clash] = await this.db
      .select({ id: schema.savedFilters.id })
      .from(schema.savedFilters)
      .where(and(eq(schema.savedFilters.brandId, ctx.brandId), eq(schema.savedFilters.nameKey, nameKey)));
    // A saved filter is found by its name, so two with one name is a bar nobody can read.
    if (clash) throw new ConflictException({ code: 'SAVED_FILTER_NAME_TAKEN', message: 'فيه فلتر محفوظ بالاسم ده. اختار اسم تاني.' });
    const [row] = await this.db
      .insert(schema.savedFilters)
      .values({ brandId: ctx.brandId, name: input.name.trim(), nameKey, params: input.params })
      .returning();
    return toSummary(row);
  }

  /** Deleting one, read only through the brand: an id from another brand finds nothing. */
  async remove(ctx: BrandContext, id: string) {
    const [row] = await this.db
      .delete(schema.savedFilters)
      .where(and(eq(schema.savedFilters.id, id), eq(schema.savedFilters.brandId, ctx.brandId)))
      .returning({ id: schema.savedFilters.id });
    if (!row) throw new NotFoundException('Saved filter not found');
    return { id: row.id, deleted: true };
  }
}

function toSummary(row: typeof schema.savedFilters.$inferSelect) {
  return {
    id: row.id,
    name: row.name,
    params: row.params ?? {},
    createdAt: (row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt)).toISOString(),
  };
}
