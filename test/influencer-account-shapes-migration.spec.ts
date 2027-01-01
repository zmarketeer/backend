import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '../src/db/db.js';
import { seedDemo } from '../src/db/seed-data.js';
import { createTestDb, type TestDb } from './db-fixtures.js';

/**
 * The shapes written before the rail drew فيديو.
 *
 * The rail filters content type inside a platform, so a shape only means something per platform: TikTok's ستوري
 * chip asks for TikTok accounts publishing stories. Accounts seeded before the rail's list and the seed's agreed
 * carried shapes their platform's rail does not draw, and on the served build three chips answered 0 while the
 * accounts were there (TikTok ستوري 0 of 50, Facebook ريلز 0 of 44, YouTube فيديو 0 of 52, 29 Dec 2026).
 *
 * This runs the backfill against rows written in the old vocabulary rather than trusting the statement, and
 * checks both ways it can go wrong: a shape surviving that its platform's rail never draws, and an account left
 * with nothing, which is the same defect from the other side.
 */
let ctx: TestDb;

const migrate = () => ctx.db.execute(sql.raw(readFileSync(new URL('../drizzle/0149_influencer_account_shapes.sql', import.meta.url), 'utf8')));

/** The vocabulary the accounts carried before this change, platform by platform. */
const OLD_SHAPES: Record<string, string[]> = {
  INSTAGRAM: ['POST', 'STORY', 'REEL'],
  FACEBOOK: ['POST', 'STORY'],
  TIKTOK: ['REEL', 'POST'],
  SNAPCHAT: ['STORY', 'POST'],
  X: ['POST'],
  YOUTUBE: ['REEL', 'POST'],
};

/** What each platform's rail draws, which is what the rows have to end up saying. */
const RAIL_SHAPES: Record<string, string[]> = {
  INSTAGRAM: ['STORY', 'POST', 'REEL'],
  FACEBOOK: ['POST', 'REEL'],
  TIKTOK: ['STORY', 'POST'],
  SNAPCHAT: ['STORY'],
  X: ['POST'],
  YOUTUBE: ['VIDEO'],
};

const writeOldVocabulary = async () => {
  for (const [platform, formats] of Object.entries(OLD_SHAPES)) {
    await ctx.db.execute(sql`update influencer_accounts set formats = ${JSON.stringify(formats)}::jsonb where platform::text = ${platform}`);
  }
};

const accountsByPlatform = async () => {
  const rows = await ctx.db.select({ platform: schema.influencerAccounts.platform, formats: schema.influencerAccounts.formats }).from(schema.influencerAccounts);
  return rows;
};

beforeAll(async () => {
  ctx = await createTestDb();
  await seedDemo(ctx.db);
}, 180000);
afterAll(async () => {
  await ctx.close();
});

describe('the shape backfill', () => {
  it('leaves every account carrying a shape its platform rail draws, and names the chips the old data cannot fill', async () => {
    await writeOldVocabulary();
    await migrate();

    const rows = await accountsByPlatform();
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      const allowed = RAIL_SHAPES[row.platform as keyof typeof RAIL_SHAPES];
      expect(row.formats.length, `account on ${row.platform} came out with no shape`).toBeGreaterThan(0);
      for (const format of row.formats) {
        expect(allowed, `${row.platform} account still carries ${format}`).toContain(format);
      }
    }

    // What a translation cannot do: give a platform a shape its old data never carried. The old Facebook list was
    // POST/STORY and the old TikTok one was REEL/POST, so after the backfill ريلز on Facebook and ستوري on TikTok
    // answer nobody. That is a true statement about the data, and the test says it rather than the migration
    // inventing a row to hide it: an account claiming a shape it never published is a false claim about a person
    // on the record brands read. The demo seed creates those accounts, so a fresh database has no empty chip.
    const shapesByPlatform = new Map<string, Set<string>>();
    for (const row of rows) {
      const shapes = shapesByPlatform.get(row.platform) ?? new Set<string>();
      for (const format of row.formats) shapes.add(format);
      shapesByPlatform.set(row.platform, shapes);
    }
    expect(shapesByPlatform.get('YOUTUBE'), 'every YouTube account is video now').toEqual(new Set(['VIDEO']));
    expect(shapesByPlatform.get('FACEBOOK')?.has('REEL') ?? false, 'no Facebook account was invented a reel').toBe(false);
    expect(shapesByPlatform.get('TIKTOK')?.has('STORY') ?? false, 'no TikTok account was invented a story').toBe(false);
  }, 120000);

  it('leaves a shape it does not know alone rather than translating it', async () => {
    await ctx.db.execute(sql`update influencer_accounts set formats = '["TWEET"]'::jsonb where id = (select id from influencer_accounts order by id limit 1)`);
    await migrate();
    const [row] = await ctx.db.select({ formats: schema.influencerAccounts.formats }).from(schema.influencerAccounts).orderBy(schema.influencerAccounts.id).limit(1);
    expect(row.formats).toEqual(['TWEET']);
  });

  it('is safe to run twice', async () => {
    await writeOldVocabulary();
    await migrate();
    const first = await accountsByPlatform();
    await migrate();
    const second = await accountsByPlatform();
    expect(second).toEqual(first);
  }, 120000);

  it('gives an account that arrived with no shape the shape its platform reaches for first, instead of stopping', async () => {
    // The deploy is the bottleneck on the morning this runs, so a row with nothing gets the default and the run
    // names it. The property this proves is that bad data does not block the release, not that it blocks it.
    await ctx.db.execute(sql`update influencer_accounts set formats = '[]'::jsonb where platform = 'YOUTUBE'`);
    await migrate();

    const youtube = await ctx.db.select({ formats: schema.influencerAccounts.formats }).from(schema.influencerAccounts).where(sql`platform = 'YOUTUBE'`);
    expect(youtube.length).toBeGreaterThan(0);
    for (const row of youtube) expect(row.formats).toEqual(['VIDEO']);

    const empty = await ctx.db.select({ count: sql<number>`count(*)::int` }).from(schema.influencerAccounts).where(sql`jsonb_array_length(formats) = 0`);
    expect(empty[0].count, 'no account is left with no shape').toBe(0);
  });
});
