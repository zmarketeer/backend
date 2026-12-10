import { readFileSync } from 'node:fs';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '../src/db/db.js';
import { settingsSchemas } from '../src/modules/platform/settings.service.js';
import { createTestApp, type TestCtx } from './helpers.js';

/**
 * A stored setting the schema no longer accepts.
 *
 * `0037_retire_credibility` rewrote the `tiers` row and left `discovery` alone, so production kept
 * `{"defaultSort":"CREDIBILITY"}` while the enum had moved to `RECOMMENDED`. One unparseable row is
 * enough: `SettingsService.all()` parses every key and the whole settings response fails, which is a
 * 500 on the console's settings screen. This exercises the migration against real rows rather than
 * trusting the statement, and asserts the rewritten value is one the schema actually takes.
 */
let ctx: TestCtx;

const migrate = () => ctx.db.execute(sql.raw(readFileSync(new URL('../drizzle/0038_discovery_default_sort.sql', import.meta.url), 'utf8')));

const setDiscovery = (value: unknown) =>
  ctx.db.insert(schema.platformSettings).values({ key: 'discovery', value: value as never }).onConflictDoUpdate({
    target: schema.platformSettings.key,
    set: { value: value as never },
  });

const discovery = async () => {
  const [row] = await ctx.db.select().from(schema.platformSettings).where(eq(schema.platformSettings.key, 'discovery'));
  return row.value as { pageSize: number; defaultSort: string };
};

beforeAll(async () => {
  ctx = await createTestApp();
}, 120000);
afterAll(async () => {
  await ctx.close();
});

describe('the retired discovery order', () => {
  it('rewrites CREDIBILITY to the order that replaced it, and the schema takes the result', async () => {
    await setDiscovery({ pageSize: 20, defaultSort: 'CREDIBILITY' });
    await migrate();
    const value = await discovery();
    expect(value.defaultSort).toBe('RECOMMENDED');
    expect(value.pageSize, 'the rest of the row is untouched').toBe(20);
    expect(settingsSchemas.discovery.safeParse(value).success).toBe(true);
  });

  it('leaves a value it does not recognise alone, so a hand-set order is never overwritten', async () => {
    await setDiscovery({ pageSize: 30, defaultSort: 'SOMETHING_ELSE' });
    await migrate();
    const value = await discovery();
    expect(value.defaultSort).toBe('SOMETHING_ELSE');
    expect(value.pageSize).toBe(30);
  });

  it('is safe to run twice', async () => {
    await setDiscovery({ pageSize: 20, defaultSort: 'CREDIBILITY' });
    await migrate();
    await migrate();
    expect((await discovery()).defaultSort).toBe('RECOMMENDED');
  });
});
