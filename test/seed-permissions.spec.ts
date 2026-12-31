import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inArray } from 'drizzle-orm';
import { schema } from '../src/db/db.js';
import { ALL_PERMISSIONS, BRANCH_STAFF_PERMISSIONS, PERMISSIONS } from '../src/common/permissions.js';
import { createSeededTestApp, type TestCtx } from './helpers.js';

/**
 * The demo accounts are seeded with the grants their role implies, and the platform's conversation codes go to
 * nobody.
 *
 * Before this, every seeded account held `[]`. An empty array is read as "no answer, so draw everything", so the
 * permission gate looked enforced and was not: the owner and the platform admin saw every screen. Seeding the grants
 * is half of the fix; the other half is the client no longer reading an empty array as a full grant, which lives in
 * the portal's own repository.
 *
 * What this pins: each demo role's list, that branch staff hold exactly the four BRANCH-scoped codes, and that no
 * brand role holds a conversation code - the platform's WhatsApp line is not a brand's.
 */
let ctx: TestCtx;
let seed: Awaited<ReturnType<typeof createSeededTestApp>>['seed'];

const emails = ['owner1@zmarketeer.com', 'owner3@zmarketeer.com', 'staff1@zmarketeer.com', 'admin@zmarketeer.com'] as const;
const grants = new Map<string, string[]>();

beforeAll(async () => {
  ({ ctx, seed } = await createSeededTestApp());
  const rows = await ctx.db
    .select({ email: schema.users.email, role: schema.users.role, permissions: schema.users.permissions })
    .from(schema.users)
    .where(inArray(schema.users.email, [...emails]));
  for (const row of rows) grants.set(row.email, row.permissions ?? []);
}, 240_000);
afterAll(async () => {
  await ctx.close();
});

const BRAND_FACING = ALL_PERMISSIONS.filter(
  (code) => code !== PERMISSIONS.CONVERSATIONS_READ && code !== PERMISSIONS.CONVERSATIONS_WRITE,
);

describe('the seeded grants', () => {
  it('gives both owners every brand-facing code and neither conversation code', () => {
    for (const email of ['owner1@zmarketeer.com', 'owner3@zmarketeer.com']) {
      expect([...grants.get(email)!].sort(), email).toEqual([...BRAND_FACING].sort());
      expect(grants.get(email), email).not.toContain(PERMISSIONS.CONVERSATIONS_READ);
      expect(grants.get(email), email).not.toContain(PERMISSIONS.CONVERSATIONS_WRITE);
    }
  });

  it('gives branch staff exactly the BRANCH-scoped codes', () => {
    expect([...grants.get('staff1@zmarketeer.com')!].sort()).toEqual([...BRANCH_STAFF_PERMISSIONS].sort());
  });

  it('gives the console account the two platform codes and no brand code', () => {
    // `admin@zmarketeer.com` is the account the console is signed into. Its conversations screen asks for
    // `conversations.write` by name, so an empty array hides the reply box on the platform's own inbox.
    expect([...grants.get('admin@zmarketeer.com')!].sort()).toEqual(
      [PERMISSIONS.CONVERSATIONS_READ, PERMISSIONS.CONVERSATIONS_WRITE].sort(),
    );
  });

  it('never puts a conversation code on a brand role', () => {
    for (const email of ['owner1@zmarketeer.com', 'owner3@zmarketeer.com', 'staff1@zmarketeer.com']) {
      expect(grants.get(email), email).not.toContain(PERMISSIONS.CONVERSATIONS_READ);
      expect(grants.get(email), email).not.toContain(PERMISSIONS.CONVERSATIONS_WRITE);
    }
  });

  it('reaches the grants through the profile read the portal uses', async () => {
    const res = await (await import('supertest')).default(ctx.http())
      .get('/v1/auth/me')
      .set({ Authorization: `Bearer ${seed.ownerToken}` });
    expect(res.status, String(res.text).slice(0, 300)).toBe(200);
    // The array the portal's rail reads: a real owner's own grants, not an empty answer.
    expect([...(res.body.permissions as string[])].sort()).toEqual([...BRAND_FACING].sort());
  });
});
