import 'reflect-metadata';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module.js';
import type { Db } from '../src/db/db.js';
import * as schema from '../src/db/schema/index.js';
import { seedCountries } from '../src/db/seed-data.js';

process.env.JWT_SECRET = 'test-secret-test-secret-123';
process.env.DATABASE_URL = 'postgres://unused';

export async function createTestApp() {
  const client = new PGlite();
  const db = drizzle(client, { schema }) as unknown as Db;
  await migrate(db as any, { migrationsFolder: './drizzle' });
  await seedCountries(db);
  const moduleRef = await Test.createTestingModule({ imports: [AppModule.forRoot(db)] }).compile();
  const app = moduleRef.createNestApplication();
  await app.init();
  return { app, db, close: async () => { await app.close(); await client.close(); } };
}
