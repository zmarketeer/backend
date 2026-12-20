import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import * as schema from '../src/db/schema/index.js';

const MIGRATIONS_DIR = './drizzle';
const SNAPSHOT_ENV = 'ZMARKETEER_PG_SNAPSHOT';

function migrationsHash(): string {
  const hash = createHash('sha256');
  const journalPath = join(MIGRATIONS_DIR, 'meta', '_journal.json');
  hash.update(readFileSync(journalPath));
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of files) {
    hash.update(file);
    hash.update(readFileSync(join(MIGRATIONS_DIR, file)));
  }
  return hash.digest('hex').slice(0, 16);
}

/**
 * Builds a real, fully migrated PGlite data directory snapshot once per migration set
 * so every test file can boot an isolated Postgres instance via `loadDataDir` instead of
 * re-running initdb and all SQL migrations from scratch.
 */
export async function setup() {
  const hash = migrationsHash();
  const snapshotPath = join(tmpdir(), `zmarketeer-pglite-${hash}.tar`);

  if (!existsSync(snapshotPath)) {
    const client = new PGlite();
    const db = drizzle(client, { schema });
    await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
    await db.insert(schema.countries).values([
      { code: 'EG', nameAr: 'مصر', nameEn: 'Egypt', currency: 'EGP', campaignsEnabled: true },
      { code: 'SA', nameAr: 'السعودية', nameEn: 'Saudi Arabia', currency: 'SAR', campaignsEnabled: true },
      { code: 'AE', nameAr: 'الإمارات', nameEn: 'United Arab Emirates', currency: 'AED', campaignsEnabled: false },
    ]);
    const dump = await client.dumpDataDir('none');
    const bytes = Buffer.from(await dump.arrayBuffer());
    const tmpPath = `${snapshotPath}.${process.pid}.tmp`;
    writeFileSync(tmpPath, bytes);
    renameSync(tmpPath, snapshotPath);
    await client.close();
  }

  process.env[SNAPSHOT_ENV] = snapshotPath;
}
