import { Inject, Injectable } from '@nestjs/common';
import { asc, sql } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';
import { TAXONOMIES } from '../../common/taxonomy.js';

/** One taxonomy entry with how many influencer profiles carry it. */
export type TaxonomyUsageRow = {
  code: string;
  profiles: number;
  /**
   * Whether the platform still lists this code.
   *
   * False is a code the data carries and the taxonomy does not - a retired category, a typo written before the write
   * path refused unknown codes, or a code from a constant that has since changed. It is returned rather than dropped,
   * because a row that vanishes from a usage table is a number nobody can act on, and it is marked so a screen can
   * draw it as "in use, not listed" instead of as an ordinary entry.
   */
  inTaxonomy: boolean;
};

export type TaxonomyUsage = { categories: TaxonomyUsageRow[]; contentProfiles: TaxonomyUsageRow[] };

/**
 * How many profiles carry each taxonomy code, in one answer.
 *
 * The console draws a usage column beside every row of its taxonomy table. Asking per code is one request per row,
 * and counting in the browser is a number that depends on how many of those requests came back - which is how a
 * failed count renders as zero. So the counting happens here, once, in two grouped queries: a code with no users is
 * a real zero, and a code nobody could count is not a value this endpoint can produce.
 *
 * Counted over every profile, not only the approved ones: the question is how many profiles carry the code, and a
 * pending profile carries it. A discovery screen's count is a different question and does not belong here.
 */
@Injectable()
export class TaxonomyUsageService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async usage(): Promise<TaxonomyUsage> {
    const [listed, categoryCounts, profileCounts] = await Promise.all([
      // The table is what the platform lists; `sort_order` is the order a person sees.
      this.db
        .select({ code: schema.categories.code })
        .from(schema.categories)
        .orderBy(asc(schema.categories.sortOrder), asc(schema.categories.code)),
      this.countByCode('categories'),
      this.countByCode('content_profile'),
    ]);

    return {
      categories: merge(listed.map((row) => row.code), categoryCounts),
      contentProfiles: merge(TAXONOMIES.contentProfiles.map((entry) => entry.code), profileCounts),
    };
  }

  /**
   * How many profiles carry each code stored in one array column.
   *
   * `jsonb_typeof` guards the unnest: a row whose value is not an array would make the whole query fail, and one bad
   * row must not be able to empty a usage table. Such a row is skipped and its code simply is not counted - it has no
   * code to count.
   */
  private async countByCode(column: 'categories' | 'content_profile') {
    const col = column === 'categories' ? schema.influencers.categories : schema.influencers.contentProfile;
    const result = await this.db.execute(sql`
      select code, count(*)::int as profiles
      from (
        select jsonb_array_elements_text(${col}) as code
        from ${schema.influencers}
        where jsonb_typeof(${col}) = 'array'
      ) stored
      group by code
    `);
    const rows = ((result as { rows?: { code: string; profiles: number }[] }).rows ?? []) as {
      code: string;
      profiles: number;
    }[];
    return new Map(rows.map((row) => [row.code, Number(row.profiles)]));
  }
}

/**
 * The listed codes with their counts, then any code the data carries that the list does not.
 *
 * A listed code always appears, with 0 when nobody uses it: that is a reading. An unlisted code appears too, marked,
 * so the table can say a profile carries something the platform no longer offers instead of silently leaving it out.
 */
function merge(listed: string[], counts: Map<string, number>): TaxonomyUsageRow[] {
  const rows: TaxonomyUsageRow[] = listed.map((code) => ({ code, profiles: counts.get(code) ?? 0, inTaxonomy: true }));
  const extra = [...counts.keys()].filter((code) => !listed.includes(code)).sort();
  for (const code of extra) rows.push({ code, profiles: counts.get(code) ?? 0, inTaxonomy: false });
  return rows;
}
