import 'reflect-metadata';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { eq } from 'drizzle-orm';
import { Test } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import type { Db } from '../src/db/db.js';
import * as schema from '../src/db/schema/index.js';
import { seedDemo } from '../src/db/seed-data.js';

process.env.JWT_SECRET = 'test-secret-test-secret-123';
// The WhatsApp seal key is its own secret, so the tests set their own too.
process.env.WHATSAPP_CREDENTIAL_KEY = 'test-whatsapp-credential-key-0123456789';
process.env.DATABASE_URL = 'postgres://unused';
process.env.S3_ENDPOINT = 'https://r2.test.example';
process.env.S3_BUCKET = 'test-bucket';
process.env.S3_ACCESS_KEY = 'test-key';
process.env.S3_SECRET_KEY = 'test-secret';
// The seed reads its password from the environment; tests supply their own, never the published one.
process.env.SEED_DEMO_PASSWORD = 'test-seed-password-1';

export { seedDemo };

/**
 * The migrated database, built once and reused, because every spec used to rebuild it.
 *
 * Replaying the journal costs about five seconds on an idle box and far more on a loaded runner, and it was being
 * paid 200 times a run for a schema that is identical every time. So it is built once per machine: the first file
 * that needs it migrates, dumps the data directory, and writes it to the OS temp directory keyed by a hash of the
 * journal; every later file - including files in other workers, which is the point, since vitest isolates per file -
 * starts from that copy.
 *
 * The key is the journal's own content, so a migration invalidates it automatically and a stale template can never
 * outlive the schema it was built from. The write is a rename, so two workers racing to build it cannot hand a
 * half-written file to a third.
 */
function templatePath(): string {
  const journal = readFileSync(join(process.cwd(), 'drizzle/meta/_journal.json'), 'utf8');
  const migrations = JSON.parse(journal).entries.map((entry: { tag: string }) => entry.tag).join(',');
  const hash = createHash('sha256').update(migrations).digest('hex').slice(0, 16);
  return join(tmpdir(), `zmarketeer-pglite-${hash}.tgz`);
}

let template: Blob | null = null;

async function migratedTemplate(): Promise<Blob> {
  if (template) return template;
  const path = templatePath();
  if (existsSync(path)) {
    template = new Blob([readFileSync(path)]);
    return template;
  }
  const client = new PGlite();
  try {
    await migrate(drizzle(client, { schema }) as never, { migrationsFolder: './drizzle' });
    const dumped = await client.dumpDataDir('gzip');
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, Buffer.from(await dumped.arrayBuffer()));
    renameSync(temporary, path);
    template = dumped;
    return template;
  } finally {
    await client.close();
  }
}

export async function createTestApp() {
  const client = await PGlite.create({ loadDataDir: await migratedTemplate() });
  const db = drizzle(client, { schema }) as unknown as Db;
  await db.insert(schema.countries).values([
    { code: 'EG', nameAr: 'مصر', nameEn: 'Egypt', currency: 'EGP', campaignsEnabled: true },
    { code: 'SA', nameAr: 'السعودية', nameEn: 'Saudi Arabia', currency: 'SAR', campaignsEnabled: true },
    { code: 'AE', nameAr: 'الإمارات', nameEn: 'United Arab Emirates', currency: 'AED', campaignsEnabled: false },
  ]);
  const moduleRef = await Test.createTestingModule({ imports: [AppModule.forRoot(db)] }).compile();
  const app = moduleRef.createNestApplication();
  await app.init();
  return {
    app,
    db,
    http: () => app.getHttpServer(),
    close: async () => {
      await app.close();
      await client.close();
    },
  };
}

export type TestCtx = Awaited<ReturnType<typeof createTestApp>>;

export const PASSWORD = process.env.SEED_DEMO_PASSWORD as string;

export async function login(ctx: TestCtx, email: string) {
  const res = await request(ctx.http()).post('/v1/auth/login').send({ email, password: PASSWORD });
  if (res.status !== 200) throw new Error(`login failed for ${email}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as { accessToken: string; refreshToken: string };
}

export function headers(token: string, brandId: string) {
  return { Authorization: `Bearer ${token}`, 'X-Brand-Id': brandId };
}

/**
 * A calendar date the fixtures can rely on, worked out when the test runs.
 *
 * The suite used to pin absolute dates, and they expired: the launch path refuses a campaign whose start
 * day has begun, so a pinned start date turns a green suite red at midnight without one line of code
 * changing. Every fixture date is now an offset from today in the branch's own timezone, which is the
 * clock the service reads.
 */
export function dayFrom(days: number, timeZone = 'Africa/Cairo'): string {
  const [y, m, d] = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date())
    .split('-')
    .map(Number);
  const base = new Date(Date.UTC(y, m - 1, d));
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

/** Seeds demo data, then returns signed-in owners, admin, branch staff and an influencer. */
export async function seededContext(ctx: TestCtx, influencerCount = 24) {
  // demoPush is off: a test that counts push deliveries must start from an empty table, and the seeded
  // rows exist so the demo screen reads as a working feature, which is a different job.
  const manifest = await seedDemo(ctx.db, { reset: true, influencerCount, demoPush: false });

  const owner = await login(ctx, 'owner1@zmarketeer.com');
  const admin = await login(ctx, 'admin@zmarketeer.com');
  const influencer = await login(ctx, 'influencer1@example.com');
  const staff = await login(ctx, 'staff1@zmarketeer.com');
  const glowOwner = await login(ctx, 'owner3@zmarketeer.com');

  // Brands are addressed by their seeded position, never by a display name.
  const [nile] = await ctx.db.select().from(schema.brands).where(eq(schema.brands.id, manifest.brandIds[0]));
  const [glow] = await ctx.db.select().from(schema.brands).where(eq(schema.brands.id, manifest.brandIds[2]));
  const nileBranches = await ctx.db.select().from(schema.branches).where(eq(schema.branches.brandId, nile.id));
  const glowBranches = await ctx.db.select().from(schema.branches).where(eq(schema.branches.brandId, glow.id));
  const [me] = await ctx.db.select().from(schema.influencers).where(eq(schema.influencers.userId, (
    await ctx.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, 'influencer1@example.com'))
  )[0].id));

  return {
    ownerToken: owner.accessToken,
    adminToken: admin.accessToken,
    influencerToken: influencer.accessToken,
    staffToken: staff.accessToken,
    glowOwnerToken: glowOwner.accessToken,
    brandId: nile.id,
    branchIds: nileBranches.map((b) => b.id),
    mixedCurrencyBrandId: glow.id,
    mixedCurrencyBranchIds: glowBranches.map((b) => b.id),
    influencerProfileId: me.id,
  };
}

export async function tokenFor(ctx: TestCtx, userId: string, role: string) {
  return ctx.app.get(JwtService).signAsync({ sub: userId, role });
}
