/**
 * The gate every demo fixture goes through, in one place.
 *
 * A demo fixture writes accounts. The first version of the permission-login fixture was a migration guarded by
 * data presence - "a database without the demo owner inserts nothing" - which reads safe and is not: production
 * carries the demo owner, so that migration would have created live accounts with the seed password on the next
 * deploy. The guard is the environment, and it lives here so every fixture is guarded the same way rather than
 * each one carrying its own copy that can drift.
 *
 *   - NODE_ENV=production is refused outright. There is no flag that overrides it.
 *   - DEMO_FIXTURE_LOGINS=yes is required, so an unattended run does nothing.
 *   - each script is a dry run unless it is passed --apply.
 */

/** Why this run must not write, or null when it may. */
export function refusalFor(env: NodeJS.ProcessEnv): string | null {
  if (env.NODE_ENV === 'production') {
    return 'refusing: NODE_ENV=production. Demo fixtures are not created on production by this script or by any deploy.';
  }
  if (env.DEMO_FIXTURE_LOGINS !== 'yes') {
    return 'refusing: set DEMO_FIXTURE_LOGINS=yes to confirm this database is one where demo fixtures belong.';
  }
  return null;
}

/** The host the connection string points at, without credentials, so an operator sees where a write would land. */
export function hostOf(databaseUrl: string): string {
  try {
    const url = new URL(databaseUrl);
    return `${url.hostname}${url.port ? `:${url.port}` : ''}${url.pathname}`;
  } catch {
    return '(unreadable DATABASE_URL)';
  }
}
