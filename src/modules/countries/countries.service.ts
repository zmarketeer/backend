import { Inject, Injectable } from '@nestjs/common';
import { asc, eq } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';

/** Countries where campaigns can be launched. Their currencies are the platform's currency list. */
@Injectable()
export class CountriesService {
  constructor(@Inject(DB) private readonly db: Db) {}

  listEnabled() {
    return this.db
      .select()
      .from(schema.countries)
      .where(eq(schema.countries.campaignsEnabled, true))
      .orderBy(asc(schema.countries.code));
  }

  listAll() {
    return this.db.select().from(schema.countries).orderBy(asc(schema.countries.code));
  }

  /** Currency list derived from enabled countries, never hard-coded. */
  async currencies() {
    const rows = await this.listEnabled();
    return [...new Set(rows.map((r) => r.currency))].sort();
  }

  async requireEnabled(code: string) {
    const [row] = await this.db
      .select()
      .from(schema.countries)
      .where(eq(schema.countries.code, code.toUpperCase()));
    return row && row.campaignsEnabled ? row : null;
  }
}
