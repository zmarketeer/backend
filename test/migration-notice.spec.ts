import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';

import { NOTICE_PREFIX, watchMigrationNotices } from '../src/db/migration-notice.js';

/**
 * A migration's RAISE NOTICE reaches the log.
 *
 * Postgres gives the notice to the driver as an event and prints nothing itself, so a process that does not listen
 * loses the only number a migration knows: how many rows it corrected. This is the wiring test for that listener -
 * it needs no database, because the failure it guards against is a listener that is never attached.
 */
describe('a migration notice', () => {
  it('is written to the log with the prefix, and once per connection', () => {
    const connection = new EventEmitter();
    const lines: string[] = [];
    watchMigrationNotices(connection, (line) => lines.push(line));
    // A second attach is what a pool that both announces its connections and hands one back would do; the notice
    // must still be one line, or a reader counting corrected rows would count them twice.
    watchMigrationNotices(connection, (line) => lines.push(line));

    connection.emit('notice', { message: 'notification action targets corrected from /chat to /chats: 5 rows' });

    expect(lines).toEqual([`${NOTICE_PREFIX} notification action targets corrected from /chat to /chats: 5 rows`]);
  });

  it('is dropped when it carries no message', () => {
    const connection = new EventEmitter();
    const lines: string[] = [];
    watchMigrationNotices(connection, (line) => lines.push(line));

    connection.emit('notice', {});
    connection.emit('notice', { message: '   ' });

    expect(lines).toEqual([]);
  });
});
