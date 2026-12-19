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
