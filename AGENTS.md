# Working in this repo

## Where the rules live

- **`README.md`** — how to run it: Node 22, `corepack enable`, the `pnpm build` before `pnpm start:api` step that catches every first clone, the environment rules, and the Conventions section (English-only code and commits, schema and migrations in `src/db/schema` and `drizzle/`, currency per branch with no FX, tests on PGlite).
- **`docs/testing.md`** — what to run before a push, and what "affected specs" actually means: the spec of the module you changed is the floor, not the ceiling.
- **`docs/deploy.md`** — the production reference: images, tags, ports, env vars, endpoints, all read from the code.
- **`docs/known-issues.md`** — behaviour found while reading the code, written down rather than explained away. Each entry says what is wrong, what would trip it, and what would settle it.

## Spec-kit

The `.specify/` scaffold and the skills under `.agents/skills/` are used for **big features only**.

Big means one of these:

- a new surface — a new screen group, a new endpoint family, a new lifecycle;
- anything that touches money, settlement or payouts.

Everything else stays on the current track and ships as a normal PR: fidelity fixes, copy changes, small bug fixes, single-screen work. The test is not how many files a change touches; it is whether it creates something new to reason about, or moves money.

Specs live in **`specs/NNN-name/`** (the directory does not exist yet; the first big feature creates it), built from the templates in `.specify/templates/`.

## Non-negotiables

Quoted from `README.md` as they are written there:

- "English-only code, identifiers, comments, schemas and commits. Arabic is UI text only."
- "Schema and migrations live in `src/db/schema` and `drizzle/` (`pnpm db:generate`)."
- "Currency is per branch, derived from the country (only campaign-enabled countries). Brand totals are per currency, no FX."
- "Tests: `pnpm test` (PGlite, no external services)."
- "Typecheck needs a bigger heap than node's default: `NODE_OPTIONS=--max-old-space-size=6144 pnpm typecheck`. At the default `tsc` dies with exit 134 ("Ineffective mark-compacts near heap limit") rather than a type error, so set it rather than reading the crash as a broken tree. CI runs the same number."
- "`pnpm start:api` is `node dist/main.api.js`, so it fails with `MODULE_NOT_FOUND` until `pnpm build` has run."

## The speckit git hooks do not auto-commit

`auto_execute_hooks` is false and every `speckit.git.commit` hook is disabled, in both `.specify/extensions.yml` and `.specify/extensions/git/git-config.yml`. A lane that commits whatever is outstanding in a shared working tree can pick up another lane's work, so committing stays a deliberate act.
