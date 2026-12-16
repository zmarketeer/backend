/**
 * Whether a migration can actually run, checked before a deploy rather than after.
 *
 * The runner does not replay the directory. It reads `drizzle/meta/_journal.json` and applies an entry only
 * when its `when` is newer than the newest row in `drizzle.__drizzle_migrations`. That comparator keeps no
 * record of what it skipped, so two different mistakes both end the same way - the file never runs, the
 * deploy is green, and the tables it creates do not exist:
 *
 *   1. An entry whose `when` is older than the entry before it. `0031_influencer_groups` (when 1796889652603,
 *      behind 0030's 1796890000000) never ran; production carried the groups code with no groups tables until
 *      `0033_saved_group_tables` created them forward.
 *
 *   2. An entry inserted into the middle of the journal after later entries were already applied. That is
 *      0052. Its `when` (1797138000000) sits correctly between 0051 (1797134400000) and 0053 (1797141600000),
 *      so the journal is perfectly ordered - but `0053_payment_cost_breakdown` had already been applied in
 *      production when 0052 landed (d982ee2 is an ancestor of ac58b7a), so the newest applied row was already
 *      past 0052's `when` and the runner skipped it. On 15 December `0074` stopped the container for 45
 *      minutes on the table 0052 was supposed to create.
 *
 * A monotonicity check catches the first and misses the second, which is why the append rule below compares
 * against the journal as the base branch has it. Both cases are fixtures in `test/migration-journal.spec.ts`,
 * so the guard is proved against what happened rather than against a synthetic ordering.
 *
 * The messages name the file and both timestamps. "Journal out of order" sends the next person to the wrong
 * place.
 */
export type JournalEntry = { idx: number; when: number; tag: string };

export type JournalOptions = {
  /** Entries already in the journal that are out of order on purpose, kept as the record of what happened. */
  knownSkipped?: readonly string[];
  /** The journal on the base branch, when a change is being checked. Enables the append rule. */
  base?: readonly JournalEntry[];
};

/**
 * The two entries that are already wrong in the journal, kept there deliberately.
 *
 * `0033_saved_group_tables` created 0031's tables forward and left the journal alone so the next person
 * could read what happened instead of a timestamp edited to satisfy a comparator. Editing them now would be
 * worse: 0052 would simply run again (it is idempotent), but 0031 is a plain CREATE TABLE and would fail on
 * tables that already exist - the same container-stopping failure in the other direction.
 *
 * So they are named here with what each cost, and the guard treats them as the record rather than as
 * violations. Anything else fails the build.
 */
export const KNOWN_SKIPPED = [
  // Never ran. Production carried the groups code with no groups tables until 0033 created them forward.
  '0031_influencer_groups',
  // Never ran. 0074 stopped the container for 45 minutes on 15 December on the table this file creates.
  '0052_social_key_pool',
] as const;

const tagOf = (file: string) => file.replace(/\.sql$/, '');

export function checkJournal(
  entries: readonly JournalEntry[],
  files: readonly string[],
  options: JournalOptions = {},
): string[] {
  const knownSkipped = options.knownSkipped ?? [];
  const problems: string[] = [];
  const tags = new Set(files.map(tagOf));
  const journalTags = new Set(entries.map((entry) => entry.tag));

  for (const file of files) {
    if (journalTags.has(tagOf(file))) continue;
    problems.push(
      `drizzle/${file}: no entry in drizzle/meta/_journal.json. The runner reads the journal, not the directory, so this file never runs and its tables never exist. Add the entry at the end with a when later than every entry already there.`,
    );
  }

  for (const entry of entries) {
    if (tags.has(entry.tag)) continue;
    problems.push(
      `drizzle/meta/_journal.json: entry ${entry.tag} (when ${entry.when}) has no drizzle/${entry.tag}.sql. The runner reads the file it names, so the next deploy fails on a missing file after the image is already built.`,
    );
  }

  for (const tag of knownSkipped) {
    if (journalTags.has(tag)) continue;
    problems.push(
      `drizzle/meta/_journal.json: ${tag} is listed in KNOWN_SKIPPED but has no entry. If it was renumbered, remove it from KNOWN_SKIPPED in src/db/migration-journal.ts so the exemption does not outlive the thing it describes.`,
    );
  }

  const ordered = [...entries].sort((a, b) => a.idx - b.idx);

  for (let i = 1; i < ordered.length; i += 1) {
    const previous = ordered[i - 1]!;
    const current = ordered[i]!;

    if (current.idx <= previous.idx) {
      problems.push(
        `drizzle/meta/_journal.json: ${current.tag} has idx ${current.idx}, not greater than ${previous.tag} at idx ${previous.idx}. The journal is read in idx order, so a repeated idx makes the order depend on where the entry sits in the file.`,
      );
    }

    if (current.when > previous.when || knownSkipped.includes(current.tag)) continue;
    problems.push(
      `drizzle/${current.tag}.sql: when ${current.when} is not later than drizzle/${previous.tag}.sql at ${previous.when}. ` +
        `The runner applies an entry only when its when is newer than the newest applied row, so this file is skipped silently - no error, no failed deploy - and anything it creates never exists. ` +
        `Give it a when later than every entry after it, or create its tables forward in a new migration.`,
    );
  }

  if (options.base && options.base.length > 0) problems.push(...checkAppend(entries, options.base));

  return problems;
}

/**
 * A migration must be appended, never inserted.
 *
 * This is the rule that catches 0052: ordered on its own, but added into the middle of a journal whose later
 * entries production had already applied. Anything already in the base keeps its idx and its when, and
 * anything new goes after all of it.
 */
function checkAppend(entries: readonly JournalEntry[], base: readonly JournalEntry[]): string[] {
  const problems: string[] = [];
  const byTag = new Map(entries.map((entry) => [entry.tag, entry]));
  const maxIdx = Math.max(...base.map((entry) => entry.idx));
  const maxWhen = Math.max(...base.map((entry) => entry.when));
  const baseTags = new Set(base.map((entry) => entry.tag));

  for (const existing of base) {
    const now = byTag.get(existing.tag);
    if (!now) continue; // A branch behind the base is not this check's business.
    if (now.idx === existing.idx && now.when === existing.when) continue;
    problems.push(
      `drizzle/meta/_journal.json: ${existing.tag} was idx ${existing.idx} / when ${existing.when} and is now idx ${now.idx} / when ${now.when}. ` +
        `An entry that production may already have applied must keep both: changing them re-runs a migration that ran, or makes the runner's comparison skip one that did not.`,
    );
  }

  for (const entry of entries) {
    if (baseTags.has(entry.tag)) continue;
    if (entry.idx > maxIdx && entry.when > maxWhen) continue;
    problems.push(
      `drizzle/${entry.tag}.sql: new entry is idx ${entry.idx} / when ${entry.when}, but the journal it is being added to already ends at idx ${maxIdx} / when ${maxWhen}. ` +
        `An entry inserted before the end is skipped forever if production has already applied a later one - that is exactly how 0052 never ran, and how 0074 came to stop the container on a table that did not exist. ` +
        `Append it with a when later than ${maxWhen}, or create its tables forward in a new migration.`,
    );
  }

  return problems;
}
