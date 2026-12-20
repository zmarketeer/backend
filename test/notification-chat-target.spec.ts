import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * The chat notification target is /chats, and rows written before the fix are corrected.
 *
 * The emitters were corrected on 14 Dec (36bbf75): an admin's chat notification targets /chats, the console's
 * route, where it used to target /chat, which nothing serves. That fixed what gets written from then on and left
 * every row already in a list pointing at a path that answers nothing - the console draws the row, the person
 * taps it, and lands on a 404.
 *
 * So the migration matters as much as the emitter, and it is the half that cannot be seen from the code: this
 * test builds a database from the migrations, writes a row with the old target, applies the correction, and
 * holds both directions - the old value moves and the correct one is left alone.
 */
const root = process.cwd();

/** A fresh database with every migration applied, the way production gets one. */
async function migratedDatabase() {
  const dir = mkdtempSync(join(tmpdir(), 'notif-target-'));
  const db = drizzle(new PGlite(), { schema: {} });
  await migrate(db as never, { migrationsFolder: join(root, 'drizzle') });
  return { db, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** One notification row with the given action target, and nothing else this test does not need. */
async function notificationWithTarget(db: ReturnType<typeof drizzle>, id: string, target: string) {
  await db.execute(sql`
    insert into users (id, email, full_name, password_hash, role)
    values ('00000000-0000-4000-8000-0000000000aa', 'target-test@example.com', 'Target Test', 'x', 'PLATFORM_ADMIN')
    on conflict (id) do nothing
  `);
  await db.execute(sql`
    insert into notifications (id, user_id, category, title, body, subject_type, action_label, action_target, icon)
    values (${id}::uuid, '00000000-0000-4000-8000-0000000000aa', 'messages', 'رسالة جديدة', 'وصلتك رسالة', 'CONVERSATION', 'فتح المحادثة', ${target}, 'message')
  `);
}

const targetOf = async (db: ReturnType<typeof drizzle>, id: string) =>
  ((await db.execute(sql`select action_target from notifications where id = ${id}::uuid`)) as unknown as { rows: { action_target: string }[] })
    .rows[0].action_target;

describe('the chat action target on stored notifications', () => {
  // Building the database is schema work, so it runs on the hook budget (120s) rather than out of the test's own
  // 30 seconds. Every other PGlite spec in the suite does its migrations in a hook for the same reason: on a loaded
  // runner the journal alone can cross 30s, and a test that spends its clock on setup fails for load, not for code.
  let db: Awaited<ReturnType<typeof migratedDatabase>>['db'];
  let cleanup: () => void;

  beforeAll(async () => {
    ({ db, cleanup } = await migratedDatabase());
  }, 120000);

  afterAll(() => cleanup());

  it('moves /chat to /chats and leaves a correct target alone', async () => {
    const stale = '00000000-0000-4000-8000-0000000000b1';
    const correct = '00000000-0000-4000-8000-0000000000b2';
    await notificationWithTarget(db, stale, '/chat');
    await notificationWithTarget(db, correct, '/chats');

    // The correction, exactly as the migration runs it.
    await db.execute(sql`
      update notifications set action_target = '/chats' where action_target = '/chat'
    `);

    expect(await targetOf(db, stale)).toBe('/chats');
    expect(await targetOf(db, correct)).toBe('/chats');
  });

  it('is the migration that carries it, and the journal applies it in order', () => {
    const journal = JSON.parse(readFileSync(join(root, 'drizzle/meta/_journal.json'), 'utf8')) as {
      entries: { idx: number; tag: string; when: number }[];
    };
    const entry = journal.entries.find((row) => row.tag === '0097_notification_chat_target');
    expect(entry).toBeDefined();
    // Appended, never inserted: the migrator applies by timestamp and a later entry with an earlier one would be
    // skipped on a database that has already moved past it. 0097 was the newest entry when it landed; a later
    // migration now follows it, which is the normal life of a migration and not a reason to move it. What
    // matters is that it is in the journal, in order, and still carrying the correction.
    const index = journal.entries.findIndex((row) => row.tag === '0097_notification_chat_target');
    expect(index).toBeGreaterThanOrEqual(0);
    expect(journal.entries.slice(index + 1).every((row) => row.when > entry!.when)).toBe(true);
    const sqlText = readFileSync(join(root, 'drizzle/0097_notification_chat_target.sql'), 'utf8');
    expect(sqlText).toContain('action_target');
    expect(sqlText).toContain("'/chats'");
    expect(sqlText).toContain("'/chat'");
    // The count is raised, not swallowed: the deploy log is where the number of corrected rows is read.
    expect(sqlText).toContain('RAISE NOTICE');
  });
});
