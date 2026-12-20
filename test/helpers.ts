import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { eq, inArray } from 'drizzle-orm';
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

let cachedSnapshotBytes: Uint8Array<ArrayBuffer> | null = null;

function loadSnapshotBlob(): Blob | undefined {
  const snapshotPath = process.env.ZMARKETEER_PG_SNAPSHOT;
  if (!snapshotPath) return undefined;
  if (!cachedSnapshotBytes) {
    cachedSnapshotBytes = Uint8Array.from(readFileSync(snapshotPath));
  }
  return new Blob([cachedSnapshotBytes]);
}

export async function createTestApp() {
  const snapshot = loadSnapshotBlob();
  const client = snapshot ? new PGlite({ loadDataDir: snapshot }) : new PGlite();
  const db = drizzle(client, { schema }) as unknown as Db;
  if (!snapshot) {
    await migrate(db as any, { migrationsFolder: './drizzle' });
    await db.insert(schema.countries).values([
      { code: 'EG', nameAr: 'مصر', nameEn: 'Egypt', currency: 'EGP', campaignsEnabled: true },
      { code: 'SA', nameAr: 'السعودية', nameEn: 'Saudi Arabia', currency: 'SAR', campaignsEnabled: true },
      { code: 'AE', nameAr: 'الإمارات', nameEn: 'United Arab Emirates', currency: 'AED', campaignsEnabled: false },
    ]);
  }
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

/** Mint an access token with the exact claims and refresh-token row AuthService.issueTokens produces, without running scrypt login. */
async function mintSeedToken(ctx: TestCtx, user: { id: string; role: string; sessionEpoch: number }) {
  const scope: { bid?: string; br?: string } = {};
  if (user.role !== 'INFLUENCER' && user.role !== 'PLATFORM_ADMIN') {
    const memberships = await ctx.db
      .select({ id: schema.brandMembers.id, brandId: schema.brandMembers.brandId })
      .from(schema.brandMembers)
      .where(eq(schema.brandMembers.userId, user.id));
    if (memberships.length === 1) {
      scope.bid = memberships[0].brandId;
      if (user.role === 'BRANCH_STAFF') {
        const branches = await ctx.db
          .select({ branchId: schema.brandMemberBranches.branchId })
          .from(schema.brandMemberBranches)
          .where(eq(schema.brandMemberBranches.memberId, memberships[0].id));
        if (branches.length === 1) scope.br = branches[0].branchId;
      }
    }
  }
  await ctx.db.insert(schema.refreshTokens).values({
    userId: user.id,
    brandId: scope.bid ?? null,
    branchId: scope.br ?? null,
    tokenHash: `seed-test-${user.id}-${Date.now()}`,
    expiresAt: new Date(Date.now() + 7 * 86_400_000),
  });
  return ctx.app.get(JwtService).signAsync({ sub: user.id, role: user.role, ep: user.sessionEpoch, ...scope });
}

/** Seeds demo data, then returns signed-in owners, admin, branch staff and an influencer. */
export async function seededContext(ctx: TestCtx, influencerCount = 24) {
  // demoPush is off: a test that counts push deliveries must start from an empty table, and the seeded
  // rows exist so the demo screen reads as a working feature, which is a different job.
  const manifest = await seedDemo(ctx.db, { reset: true, influencerCount, demoPush: false });

  const seedEmails = [
    'owner1@zmarketeer.com',
    'admin@zmarketeer.com',
    'influencer1@example.com',
    'staff1@zmarketeer.com',
    'owner3@zmarketeer.com',
  ] as const;
  const userRows = await ctx.db
    .select({ id: schema.users.id, email: schema.users.email, role: schema.users.role, sessionEpoch: schema.users.sessionEpoch })
    .from(schema.users)
    .where(inArray(schema.users.email, [...seedEmails]));
  const byEmail = new Map(userRows.map((u) => [u.email, u]));
  const tokenForEmail = async (email: string) => {
    const user = byEmail.get(email);
    if (!user) throw new Error(`seeded user not found: ${email}`);
    return mintSeedToken(ctx, user);
  };

  const [ownerToken, adminToken, influencerToken, staffToken, glowOwnerToken] = await Promise.all(
    seedEmails.map(tokenForEmail),
  );

  // Brands are addressed by their seeded position, never by a display name.
  const [nile] = await ctx.db.select().from(schema.brands).where(eq(schema.brands.id, manifest.brandIds[0]));
  const [glow] = await ctx.db.select().from(schema.brands).where(eq(schema.brands.id, manifest.brandIds[2]));
  const nileBranches = await ctx.db.select().from(schema.branches).where(eq(schema.branches.brandId, nile.id));
  const glowBranches = await ctx.db.select().from(schema.branches).where(eq(schema.branches.brandId, glow.id));
  const influencerUser = byEmail.get('influencer1@example.com')!;
  const [me] = await ctx.db.select().from(schema.influencers).where(eq(schema.influencers.userId, influencerUser.id));

  return {
    ownerToken,
    adminToken,
    influencerToken,
    staffToken,
    glowOwnerToken,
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
