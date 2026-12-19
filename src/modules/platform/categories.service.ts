import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { asc, eq, inArray } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';

/**
 * The categories the platform offers, read from the table rather than from a constant.
 *
 * Two things this service exists to make true. The titles live in rows, so a title can be corrected without a
 * deploy. And a code that is not a category is refused **with the code named**: the constant made an unknown code
 * impossible, and a table has to say so explicitly - a blank category on a brand's screen is what happens when it
 * does not.
 */
@Injectable()
export class CategoriesService {
  constructor(@Inject(DB) private readonly db: Db) {}

  /**
   * The categories on offer, in the order a person should see them.
   *
   * Retired rows are left out here rather than filtered by each caller: "what a person may pick" is one question,
   * and two callers answering it differently is how a retired category stays on one screen and not another.
   */
  async list() {
    return this.db
      .select()
      .from(schema.categories)
      .where(eq(schema.categories.isActive, true))
      .orderBy(asc(schema.categories.sortOrder), asc(schema.categories.code));
  }

  /** The codes a new selection may pick: active categories only. */
  async activeCodes(): Promise<string[]> {
    const rows = await this.list();
    return rows.map((row) => row.code);
  }

  /**
   * Refuses any code that is not a category a new selection may pick, naming it.
   *
   * Two different refusals hide behind one check. A code that is not in the table never existed and is refused
   * outright. A code that exists but is retired is refused for a *new* selection - and `alreadyHeld` is how a
   * profile that was written before the retirement can be saved again without losing the category it carries:
   * "you cannot pick this now" and "this never existed" are not the same sentence, and neither is "you already
   * have it".
   */
  async assertKnown(codes: string[], alreadyHeld: string[] = []): Promise<void> {
    const wanted = [...new Set(codes.filter((code) => typeof code === 'string' && code.length > 0))];
    if (wanted.length === 0) return;
    const rows = await this.db
      .select({ code: schema.categories.code, isActive: schema.categories.isActive })
      .from(schema.categories)
      .where(inArray(schema.categories.code, wanted));
    const known = new Map(rows.map((row) => [row.code, row.isActive]));
    const held = new Set(alreadyHeld);
    const unknown = wanted.filter((code) => !known.has(code));
    const retired = wanted.filter((code) => known.get(code) === false && !held.has(code));
    if (unknown.length > 0 || retired.length > 0) {
      const parts: string[] = [];
      if (unknown.length > 0) parts.push(`These are not categories: ${unknown.join(', ')}`);
      if (retired.length > 0) parts.push(`These categories are no longer offered: ${retired.join(', ')}`);
      throw new BadRequestException({
        code: 'UNKNOWN_CATEGORY',
        message: parts.join('. '),
        categories: [...unknown, ...retired],
      });
    }
  }
}
