#!/usr/bin/env tsx
/**
 * Refuse a merge whose migration journal cannot be applied.
 *
 * Runs in the quality job before lint and typecheck, on every pull request and every push to main, so a
 * journal that would skip a migration fails here instead of in production. The rule and the two cases that
 * motivated it are documented in `src/db/migration-journal.ts`.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KNOWN_SKIPPED, checkJournal, type JournalEntry } from '../src/db/migration-journal.js';

const here = dirname(fileURLToPath(import.meta.url));
const drizzle = join(here, '..', 'drizzle');

const journal = JSON.parse(readFileSync(join(drizzle, 'meta', '_journal.json'), 'utf8')) as { entries: JournalEntry[] };
const files = readdirSync(drizzle).filter((name) => name.endsWith('.sql'));

/**
 * The journal as the base branch has it, when a base ref is available.
 *
 * This is what makes the append rule real: a migration added in the middle of a journal whose later entries
 * production already applied is skipped forever, and nothing about the file itself shows it. Without a base
 * ref the append rule is skipped and the ordering rules still run, so the step never silently checks nothing.
 */
const baseRef = process.env.JOURNAL_BASE_REF?.trim();
let base: JournalEntry[] | undefined;
if (baseRef) {
  try {
    const raw = execFileSync('git', ['show', `${baseRef}:drizzle/meta/_journal.json`], { encoding: 'utf8' });
    base = (JSON.parse(raw) as { entries: JournalEntry[] }).entries;
    console.log(`migration journal: comparing against ${baseRef} (${base.length} entries there).`);
  } catch (error) {
    console.error(`::error::could not read the journal at ${baseRef}, so the append rule cannot run: ${(error as Error).message}`);
    process.exit(2);
  }
}

const problems = checkJournal(journal.entries, files, { knownSkipped: KNOWN_SKIPPED, base });

if (problems.length > 0) {
  for (const problem of problems) console.error(`::error::${problem}`);
  console.error(`\nmigration journal: ${problems.length} problem(s) across ${files.length} files and ${journal.entries.length} entries.`);
  process.exit(1);
}

console.log(`migration journal: ${journal.entries.length} entries, ${files.length} files, every entry later than the one before it.`);
