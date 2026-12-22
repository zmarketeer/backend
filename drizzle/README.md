# Migrations

Two files per change: the SQL, and an entry in `meta/_journal.json` whose `when` is later than the one before it.
A file with no entry never runs, and an entry older than its predecessor is skipped forever - `test/migration-journal.spec.ts`
pins both.

## A migration must only add

New tables, new nullable columns, new indexes, new enum values. Not a dropped or renamed column, not a narrowed type,
not a `NOT NULL` without a default in the same change that starts writing it. A destructive change goes in two
deploys: one that stops reading the column, and a later one that drops it once no image in use refers to it.

The reason is in `docs/deploy.md` under "Migrations" - read it before writing one. Short version: the database is
longer-lived than any image, so a rollback is a redeploy of a previous image and that image's code has to still work
against a schema a newer deploy changed. A destructive migration makes the rollback path impossible exactly when it
is needed most.

## It is checked, not just written down

`test/migration-safety.spec.ts` scans every `.sql` file here for `DROP COLUMN`, `DROP TABLE`, `RENAME` and
`ALTER COLUMN ... TYPE` / `SET NOT NULL`, and fails unless the file is declared in that test with a reason and the
deploy it ships in. The list is empty today and that is the state to keep it in. If you need to declare one, the
declaration is the promise that the code reading the old shape is already gone from production.
