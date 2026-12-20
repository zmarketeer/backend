# Testing: what to run before a push

The rule is `pnpm lint`, `pnpm typecheck`, and the affected specs. The hard part is
"affected", and the mistake is reading it as "the spec for the feature I touched".
Three red CI runs in one day came from that reading, so here is the wider net.

## Run the spec of the module you changed

Obvious, and not enough on its own.

## Run every spec that boots a process or builds an environment

A change to `src/config.ts` reaches every spec that constructs an env map or spawns
the api, because a newly required variable makes both fail with a message about the
environment rather than about your feature:

- `test/config.spec.ts` builds its own env map
- `test/graceful-shutdown.spec.ts` spawns `test/fixtures/api-child.mjs`

If you make a config variable required, those two fail first, and they are the ones
that tell you the variable really is required everywhere it needs to be. That is a
feature of the failure, not a nuisance: the api refuses to start rather than running
with a guessed value.

## Run every spec that imports the module you changed

`rg -l "from '.*your-module" test/` is the cheap version. A guard, a shared service or
a schema change reaches specs you would not guess.

## Run the migration spec when you add a migration

`test/migration-incremental.spec.ts` applies migrations in order to a database that is
already behind. A migration that is not listed in `drizzle/meta/_journal.json` is not
applied at all, and the spec is what catches that.

## A test that passes because of a bug is worse than no test

When a change alters a contract on purpose, the specs that pinned the old contract
have to change with it, and the diff should say which behaviour is now expected
instead of deleting the case. If you cannot say why the old assertion was wrong, you
have not finished deciding the change.

## Regenerate `openapi.json` when a request or response shape changes

`test/openapi.spec.ts` compares the committed `openapi.json` against what the routes
declare, so any change to a request or response schema owes the regenerated file in the
same commit:

    pnpm build && WHATSAPP_CREDENTIAL_KEY=<any 32+ chars> node dist/openapi/export.js

`pnpm openapi` does both steps, but its build needs `WHATSAPP_CREDENTIAL_KEY`, which the
repo `.env` does not carry - so either export it for that one command or run the export
against the build the same command produced. The failure without it is shard 4 going red
on a schema change that was otherwise correct.

## Where the suite's time goes (baseline, 20 December 2026)

The suite is 200 spec files. `pnpm exec vitest run` runs them across four shards at two
workers each on the delivery path, and on a runner the test phase is what the pipeline
waits for: the last successful main run (`50620536193`) spent 10m07s, 21m31s, 10m43s and
10m19s in the four shards, against 2m10s for lint and typecheck and under six minutes for
the image and the deploy. An earlier run (`50595955394`) took from 07:40 to 09:10 from the
first job start to the last shard finishing, most of that queue.

That time is not the rules. It is `createTestApp()`: a PGlite instance, the whole drizzle
journal applied from scratch, three country rows, a compiled Nest module and an initialised
application, once per spec file. On an idle box the migration replay alone measures 5.3
seconds; on a shared runner the same file takes 45 to 60. Fifty files per shard, two at a
time, is where the twenty minutes come from.

Counted by what each file imports, before any change:

| Pile | Files | What it is |
|---|---|---|
| Pure unit | 30 | No database, no app boot. A function, its input and its output. |
| Integration | 170 | Imports `createTestApp` or builds a PGlite itself. |
| **Total** | **200** | |

Two readings inside the integration pile, because they say where the win is:

- **40** files call `createTestApp` and never make an HTTP request themselves.
- **6** of those never call a route and never query the database directly:
  `test/settings-numbers.spec.ts`, `test/key-pool.spec.ts`,
  `test/admin-route-assertion.spec.ts`, `test/private-bucket.spec.ts`,
  `test/campaign-metrics-day.spec.ts`, `test/social-facts.spec.ts`. They were the first
  candidates for conversion, and reading them says what they are: five of the six build a
  service that needs the application (`SettingsService`, `ScrapingPoolsService`,
  `StorageService`, `CampaignMetricsService`, `SocialFactsService`), so what they need is a
  cheaper database, not a deleted harness. The sixth, `admin-route-assertion.spec.ts`, is
  mixed: two of its four cases test pure functions, and two exist to prove the real
  application boots under the assertion and that a seeded admin token reaches the guarded
  surface. Only those first two are harness they do not need.
- **5** files seed the demo (200+ influencers) on top of that.

The reading changes the order of the work. Deleting harness from files that turned out to
use it would have been the obvious move and the wrong one; the bulk of the win is in the
170 that genuinely need a database, which pay 5.3 seconds of schema replay per file for
rows they then replace anyway.

The target, in order of size of the win: those 6 and as much of the 40 as reading them
supports become pure unit tests with no database at all; the 170 that genuinely need one
stop rebuilding the schema per file and start from a migrated database copied into place;
and the rules asserted in more than one place keep one copy, named in the commit that
removes the other.
