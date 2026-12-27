import { serviceName, writeLine } from '../common/json-logger.js';
/**
 * A migration's own account of what it changed, sent to the process log.
 *
 * Migrations raise `RAISE NOTICE` for the one thing only they know: how many rows the statement it just ran
 * actually touched. Postgres hands a notice to the driver as an event and prints nothing on its own, and node-pg
 * emits it on the client - so with nobody listening, every notice this repository has written was dropped on the
 * floor. That is how a deploy ends with a log that says only "migrations applied" while the migration itself knew
 * the number, and the count has to be reconstructed from a backup afterwards.
 *
 * The listener is attached per connection rather than once: the migrator borrows connections from the pool, so
 * the one the notice arrives on is not necessarily the one this process happened to open first.
 */
type NoticeEmitter = {
  on(event: 'notice', listener: (notice: { message?: string }) => void): unknown;
};

/** Attached connections, so a connection that reaches us twice does not log its notice twice. */
const watching = new WeakSet<object>();

/** Prefix that makes a notice greppable in a deploy log next to the Nest lines. */
export const NOTICE_PREFIX = 'migration notice:';

/**
 * Send this connection's notices to stdout, once.
 *
 * A notice with no message is dropped rather than printed as an empty line: the value of this log is that a line
 * in it is a fact, and a blank one would be noise a reader has to decide about.
 */
export function watchMigrationNotices(
  connection: NoticeEmitter,
  log: (line: string) => void = (line) => writeLine(serviceName('zmarketeer-api'), 'INFO', line),
): void {
  if (watching.has(connection)) return;
  watching.add(connection);
  connection.on('notice', (notice) => {
    const message = notice?.message?.trim();
    if (!message) return;
    log(`${NOTICE_PREFIX} ${message}`);
  });
}
