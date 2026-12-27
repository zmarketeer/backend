import { Inject, Injectable } from '@nestjs/common';
import { asc, eq } from 'drizzle-orm';
import { DB, schema, type Db } from '../../db/db.js';

/**
 * How many hours between profile refreshes, per scraping priority.
 *
 * The one place the mapping lives. The console prints it beside each choice on the add-country screen, so the
 * number it shows is read from here through the country row rather than typed into the screen - otherwise the
 * two drift the first time the cadence moves.
 *
 * Nothing in the sweep reads this yet: changing how often a country is scraped changes what the platform spends
 * on the scraping APIs, so that is a decision on its own rather than a side effect of storing the preference.
 */
export const SCRAPING_PRIORITY_HOURS: Record<'HIGH' | 'MEDIUM' | 'LOW', number> = { HIGH: 6, MEDIUM: 24, LOW: 168 };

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
