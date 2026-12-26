import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import type { Db } from '../src/db/db.js';
import * as schema from '../src/db/schema/index.js';
import './fixture-env.js';

const snapshotCache = new Map<string, Uint8Array<ArrayBuffer>>();

export function loadSnapshotBlob(envKey: string): Blob | undefined {
  const snapshotPath = process.env[envKey];
  if (!snapshotPath) return undefined;
  let bytes = snapshotCache.get(snapshotPath);
  if (!bytes) {
    bytes = Uint8Array.from(readFileSync(snapshotPath));
    snapshotCache.set(snapshotPath, bytes);
  }
  return new Blob([bytes]);
}

/** An isolated migrated database for tests that don't need the HTTP application or Nest providers. */
export async function createTestDb() {
  const snapshot = loadSnapshotBlob('ZMARKETEER_PG_SNAPSHOT');
  const client = snapshot ? new PGlite({ loadDataDir: snapshot }) : new PGlite();
  const db = drizzle(client, { schema }) as unknown as Db;
  if (!snapshot) {
    try {
      await migrate(db as any, { migrationsFolder: './drizzle' });
      await db.insert(schema.countries).values([
        { code: 'EG', nameAr: 'مصر', nameEn: 'Egypt', currency: 'EGP', campaignsEnabled: true },
        { code: 'SA', nameAr: 'السعودية', nameEn: 'Saudi Arabia', currency: 'SAR', campaignsEnabled: true },
        { code: 'AE', nameAr: 'الإمارات', nameEn: 'United Arab Emirates', currency: 'AED', campaignsEnabled: false },
      ]);
    } catch (error) {
      await client.close();
      throw error;
    }
  }
  return { db, close: () => client.close() };
}

export type TestDb = Awaited<ReturnType<typeof createTestDb>>;
