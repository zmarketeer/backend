import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { describe, expect, it } from 'vitest';
import * as schema from '../src/db/schema/index.js';

/**
 * Migration 0146 gives every campaign a code, and the numbers it hands out follow the calendar.
 *
 * The point of a short number two people quote to each other is that 1001 came before 1002, so the backfill cannot
 * leave the order to the planner. This test builds a database, takes the column away again, writes campaigns whose
 * `created_at` disagrees with the order they were inserted, and runs the real migration file over them.
 */
const MIGRATION = readFileSync('drizzle/0146_campaign_code.sql', 'utf8');

describe('the campaign code backfill', () => {
  it('numbers existing campaigns by when they were created, and the counter continues past them', async () => {
    const client = new PGlite();
    const db = drizzle(client, { schema }) as any;
    await migrate(db, { migrationsFolder: './drizzle' });

    // Back to the state production is in: no column, no sequence, and campaigns that predate both.
    await client.exec(`
      alter table campaigns drop column code;
      drop sequence campaign_code_seq;
      insert into users (id, email, password_hash, full_name, role)
        values ('11111111-1111-4111-8111-111111111111', 'owner@example.test', 'x', 'Owner', 'PLATFORM_ADMIN');
      insert into organizations (id, name, owner_user_id)
        values ('22222222-2222-4222-8222-222222222222', 'Org', '11111111-1111-4111-8111-111111111111');
      insert into brands (id, organization_id, name)
        values ('33333333-3333-4333-8333-333333333333', '22222222-2222-4222-8222-222222222222', 'Brand');
    `);

    // Inserted in an order that disagrees with the calendar, so an unordered backfill cannot pass by accident.
    const insert = (id: string, name: string, createdAt: string) =>
      client.exec(`
        insert into campaigns (id, brand_id, name, currency, created_at)
        values ('${id}', '33333333-3333-4333-8333-333333333333', '${name}', 'EGP', '${createdAt}');
      `);
    await insert('44444444-4444-4444-8444-444444444444', 'third', '2026-01-03T00:00:00Z');
    await insert('55555555-5555-4555-8555-555555555555', 'first', '2026-01-01T00:00:00Z');
    await insert('66666666-6666-4666-8666-666666666666', 'second', '2026-01-02T00:00:00Z');
    // Two written in the same second: the id breaks the tie, so the order is decided rather than left to the planner.
    await insert('88888888-8888-4888-8888-888888888888', 'tie-later', '2026-01-04T00:00:00Z');
    await insert('77777777-7777-4777-8777-777777777777', 'tie-earlier', '2026-01-04T00:00:00Z');

    await client.exec(MIGRATION);

    const codes = await client.query<{ name: string; code: string }>(`select name, code from campaigns order by code`);
    expect(codes.rows.map((row) => [row.name, row.code])).toEqual([
      ['first', 'CMP-1001'],
      ['second', 'CMP-1002'],
      ['third', 'CMP-1003'],
      ['tie-earlier', 'CMP-1004'],
      ['tie-later', 'CMP-1005'],
    ]);

    // The default and the counter: a campaign written afterwards gets the next number, not a backfilled one.
    await insert('99999999-9999-4999-8999-999999999999', 'after', '2026-01-05T00:00:00Z');
    const [next] = (await client.query<{ code: string }>(`select code from campaigns where name = 'after'`)).rows;
    expect(next.code).toBe('CMP-1006');

    // And the constraint is real, not decoration.
    await expect(
      client.exec(`insert into campaigns (id, brand_id, name, currency, code)
        values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '33333333-3333-4333-8333-333333333333', 'dup', 'EGP', 'CMP-1001')`),
    ).rejects.toThrow(/campaigns_code_unique|duplicate key/);

    await client.close();
  }, 180_000);
});
