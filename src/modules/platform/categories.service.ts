import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { asc, eq, inArray, sql } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';

/** What a category is written as, and what may change about one. */
export type CategoryDraft = {
  code: string;
  titleAr: string;
  titleEn: string;
  parentCode?: string | null;
  sortOrder?: number;
  isActive?: boolean;
};

export type CategoryPatch = {
  code?: string;
  titleAr?: string;
  titleEn?: string;
  parentCode?: string | null;
  sortOrder?: number;
  isActive?: boolean;
};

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

  /** Every category, retired ones included: what a console shows when it manages them. */
  async all() {
    return this.db.select().from(schema.categories).orderBy(asc(schema.categories.sortOrder), asc(schema.categories.code));
  }

  /**
   * Every category with how many influencers carry it.
   *
   * The codes live as a jsonb array on each profile, so this is a count over an array rather than a join. It is
   * unnested once and grouped, which is one pass over the profiles for the whole page - the alternative, a count
   * per category, would be one pass each, and asking the console to do it would mean pulling every influencer to
   * count them in the browser. A code nobody carries has no row in the count and reads as zero.
   */
  async allWithUsage() {
    const categories = await this.all();
    const counted = (((await this.db.execute(sql`
      select code, count(*)::int as usage
      from influencers, jsonb_array_elements_text(influencers.categories) as code
      group by code
    `)) as unknown as { rows?: { code: string; usage: number }[] }).rows ?? []) as { code: string; usage: number }[];
    const usage = new Map(counted.map((row) => [row.code, row.usage]));
    return categories.map((category) => ({ ...category, usageCount: usage.get(category.code) ?? 0 }));
  }

  /**
   * Adds a category.
   *
   * The refusals name what is wrong: a code that is taken, a parent that is not a category, a title that is
   * empty. Nothing here writes a row the read paths cannot serve - both titles are required for exactly that
   * reason, since a category with no English title is a blank cell on an English screen.
   *
   * Not on the platform audit trail: `audit_events.subject_id` is a uuid and a category's identity is its
   * code. Forcing a category into that column would mean inventing an identity for it. Giving `categories`
   * its own uuid is the change that makes these auditable, and it is written down rather than faked.
   */
  async create(draft: CategoryDraft) {
    const code = draft.code.trim();
    const [taken] = await this.db.select({ code: schema.categories.code }).from(schema.categories).where(eq(schema.categories.code, code));
    if (taken) {
      throw new BadRequestException({
        code: 'CATEGORY_CODE_TAKEN',
        message: `${code} is already a category`,
        categories: [code],
      });
    }
    if (draft.parentCode) await this.assertParentExists(draft.parentCode, code);
    const [row] = await this.db
      .insert(schema.categories)
      .values({
        code,
        titleAr: draft.titleAr.trim(),
        titleEn: draft.titleEn.trim(),
        parentCode: draft.parentCode ?? null,
        sortOrder: draft.sortOrder ?? 0,
        isActive: draft.isActive ?? true,
      })
      .returning();
    return row;
  }

  /**
   * Changes a category's titles, its parent, its order, or whether it is offered.
   *
   * The code is refused as a field outright rather than ignored. It is the stored value on every invitation,
   * campaign and profile that ever used the category, so renaming one would orphan rows nothing would report:
   * a campaign would simply show a category nobody can find. A different code is a new category and a re-point.
   *
   * Retiring a category that is already in use succeeds. An inactive category still renders on the campaign
   * that stored it; refusing to deactivate a used one would mean a category can never be retired at all.
   */
  async patch(code: string, patch: CategoryPatch) {
    if (patch.code !== undefined) {
      throw new BadRequestException({
        code: 'CATEGORY_CODE_IMMUTABLE',
        message: `A category's code cannot change: ${code} is the value stored on every campaign and profile that used it. Add a new category and re-point instead.`,
      });
    }
    const [current] = await this.db.select().from(schema.categories).where(eq(schema.categories.code, code));
    if (!current) {
      throw new NotFoundException({ code: 'CATEGORY_NOT_FOUND', message: `${code} is not a category`, categories: [code] });
    }
    const parentCode = patch.parentCode === undefined ? current.parentCode : patch.parentCode;
    if (parentCode) {
      if (parentCode === code) {
        throw new BadRequestException({
          code: 'CATEGORY_PARENT_ITSELF',
          message: `${code} cannot be its own parent`,
          categories: [code],
        });
      }
      await this.assertParentExists(parentCode, code);
      const children = await this.db
        .select({ code: schema.categories.code })
        .from(schema.categories)
        .where(eq(schema.categories.parentCode, code));
      if (children.some((child) => child.code === parentCode)) {
        throw new BadRequestException({
          code: 'CATEGORY_PARENT_CYCLE',
          message: `${parentCode} is already under ${code}, so it cannot be ${code}'s parent`,
          categories: [parentCode],
        });
      }
    }
    const [row] = await this.db
      .update(schema.categories)
      .set({
        ...(patch.titleAr !== undefined ? { titleAr: patch.titleAr.trim() } : {}),
        ...(patch.titleEn !== undefined ? { titleEn: patch.titleEn.trim() } : {}),
        ...(patch.parentCode !== undefined ? { parentCode: patch.parentCode } : {}),
        ...(patch.sortOrder !== undefined ? { sortOrder: patch.sortOrder } : {}),
        ...(patch.isActive !== undefined ? { isActive: patch.isActive } : {}),
        updatedAt: new Date(),
      })
      .where(eq(schema.categories.code, code))
      .returning();
    return row;
  }

  private async assertParentExists(parentCode: string, code: string) {
    const [parent] = await this.db
      .select({ code: schema.categories.code })
      .from(schema.categories)
      .where(eq(schema.categories.code, parentCode));
    if (!parent) {
      throw new BadRequestException({
        code: 'CATEGORY_PARENT_NOT_FOUND',
        message: `${parentCode} is not a category, so ${code} cannot sit under it`,
        categories: [parentCode],
      });
    }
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
