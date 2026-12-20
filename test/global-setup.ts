import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { inArray } from 'drizzle-orm';
import { todayInOperatingZone } from '../src/common/local-day.js';
import type { Db } from '../src/db/db.js';
import * as schema from '../src/db/schema/index.js';
import { seedDemo } from '../src/db/seed-data.js';

const MIGRATIONS_DIR = './drizzle';
const SNAPSHOT_ENV = 'ZMARKETEER_PG_SNAPSHOT';
const SEEDED_SNAPSHOT_ENV = 'ZMARKETEER_PG_SEEDED_SNAPSHOT';
const SEED_PASSWORD = 'test-seed-password-1';
const SEED_EMAILS = [
  'owner1@zmarketeer.com',
  'admin@zmarketeer.com',
  'influencer1@example.com',
  'staff1@zmarketeer.com',
  'owner3@zmarketeer.com',
] as const;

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

async function writeSnapshotAtomically(client: PGlite, targetPath: string): Promise<Buffer> {
  const dump = await client.dumpDataDir('none');
  const bytes = Buffer.from(await dump.arrayBuffer());
  const tmpPath = `${targetPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, bytes);
  renameSync(tmpPath, targetPath);
  return bytes;
}

/**
 * Builds two real PGlite data directory snapshots once per migration set:
 *  1. Migrated empty database (with the 3 default countries) for tests that seed custom fixtures.
 *  2. Default seeded database (24 influencers, demoPush off, refresh token rows) keyed by
 *     migrations hash + operating day so standard seeded specs skip resetAll(), scrypt, and seed SQL.
 */
export async function setup() {
  process.env.SEED_DEMO_PASSWORD ||= SEED_PASSWORD;
  const migHash = migrationsHash();
  const snapshotPath = join(tmpdir(), `zmarketeer-pglite-${migHash}.tar`);

  let migratedBytes: Buffer;
  if (!existsSync(snapshotPath)) {
    const client = new PGlite();
    const db = drizzle(client, { schema });
    await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
    await db.insert(schema.countries).values([
      { code: 'EG', nameAr: 'مصر', nameEn: 'Egypt', currency: 'EGP', campaignsEnabled: true },
      { code: 'SA', nameAr: 'السعودية', nameEn: 'Saudi Arabia', currency: 'SAR', campaignsEnabled: true },
      { code: 'AE', nameAr: 'الإمارات', nameEn: 'United Arab Emirates', currency: 'AED', campaignsEnabled: false },
    ]);
    migratedBytes = await writeSnapshotAtomically(client, snapshotPath);
    await client.close();
  } else {
    migratedBytes = readFileSync(snapshotPath);
  }

  const seededKey = createHash('sha256')
    .update(`${migHash}:${todayInOperatingZone()}:${process.env.SEED_DEMO_PASSWORD}`)
    .digest('hex')
    .slice(0, 16);
  const seededPath = join(tmpdir(), `zmarketeer-pglite-seeded-${seededKey}.tar`);

  const seededMetaPath = `${seededPath}.json`;

  if (!existsSync(seededPath) || !existsSync(seededMetaPath)) {
    const blob = new Blob([Uint8Array.from(migratedBytes)]);
    const client = new PGlite({ loadDataDir: blob });
    const db = drizzle(client, { schema }) as unknown as Db;
    const manifest = await seedDemo(db, { reset: false, influencerCount: 24, demoPush: false });
    const users = await db
      .select({ id: schema.users.id, email: schema.users.email })
      .from(schema.users)
      .where(inArray(schema.users.email, [...SEED_EMAILS]));
    if (users.length > 0) {
      await db.insert(schema.refreshTokens).values(
        users.map((u) => ({
          userId: u.id,
          brandId: null,
          branchId: null,
          tokenHash: `seed-test-${u.id}-snapshot`,
          expiresAt: new Date(Date.now() + 7 * 86_400_000),
        })),
      );
    }
    await writeSnapshotAtomically(client, seededPath);
    writeFileSync(seededMetaPath, JSON.stringify({ nileId: manifest.brandIds[0], glowId: manifest.brandIds[2] }));
    await client.close();
  }

  process.env[SNAPSHOT_ENV] = snapshotPath;
  process.env[SEEDED_SNAPSHOT_ENV] = seededPath;
}
