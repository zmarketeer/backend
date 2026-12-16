import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { KNOWN_SKIPPED, checkJournal, type JournalEntry } from '../src/db/migration-journal.js';

/**
 * The two migrations that never ran, as fixtures.
 *
 * These are not invented orderings. The timestamps are the ones in `drizzle/meta/_journal.json` on the day
 * each was skipped, and each one cost something real: 0031 left production running the groups code with no
 * groups tables, and 0052 was the missing table that stopped the container for 45 minutes on 15 December.
 * A guard tested only against a synthetic out-of-order pair would not prove it catches this shape.
 */
const entry = (idx: number, when: number, tag: string): JournalEntry => ({ idx, when, tag });
const file = (tag: string) => `${tag}.sql`;

const around0031 = [
  entry(29, 1796884531794, '0029_dazzling_human_torch'),
  entry(30, 1796890000000, '0030_campaign_decision_reason'),
  entry(31, 1796889652603, '0031_influencer_groups'),
  entry(32, 1796891066458, '0032_approval_keeps_visibility'),
];

const around0052 = [
  entry(50, 1797130800000, '0050_organization_commercial'),
  entry(51, 1797141600000, '0051_social_grants'),
  entry(52, 1797138000000, '0052_social_key_pool'),
  entry(53, 1797145200000, '0053_payment_cost_breakdown'),
];

describe('a migration the runner would skip', () => {
  it('catches 0031, and names the file and both timestamps', () => {
    const problems = checkJournal(around0031, around0031.map((e) => file(e.tag)));
    expect(problems).toHaveLength(1);
    const [problem] = problems;
    expect(problem).toContain('drizzle/0031_influencer_groups.sql');
    expect(problem).toContain('1796889652603');
    expect(problem).toContain('1796890000000');
    expect(problem).toContain('skipped silently');
  });

  it('catches 0052, the one that took production down', () => {
    const problems = checkJournal(around0052, around0052.map((e) => file(e.tag)));
    expect(problems).toHaveLength(1);
    const [problem] = problems;
    expect(problem).toContain('drizzle/0052_social_key_pool.sql');
    expect(problem).toContain('1797138000000');
    expect(problem).toContain('1797141600000');
  });

  it('catches 0052 by the append rule, because its ordering is fine and its position is not', () => {
    // The journal at d982ee2, before the scraper-pool work landed: 0053 was already there and applied.
    const base = [
      entry(50, 1797130800000, '0050_organization_commercial'),
      entry(51, 1797134400000, '0051_social_grants'),
      entry(53, 1797141600000, '0053_payment_cost_breakdown'),
    ];
    // ac58b7a inserted 0052 at idx 52 with a when from before the branch point.
    const head = [
      entry(50, 1797130800000, '0050_organization_commercial'),
      entry(51, 1797134400000, '0051_social_grants'),
      entry(52, 1797138000000, '0052_social_key_pool'),
      entry(53, 1797141600000, '0053_payment_cost_breakdown'),
    ];
    // Ordering alone says nothing: this journal is perfectly ordered, which is why a monotonicity check misses it.
    expect(checkJournal(head, head.map((e) => file(e.tag)))).toEqual([]);
    const problems = checkJournal(head, head.map((e) => file(e.tag)), { base });
    const appended = problems.filter((problem) => problem.includes('drizzle/0052_social_key_pool.sql: new entry'));
    expect(appended).toHaveLength(1);
    expect(appended[0]).toContain('1797138000000');
    expect(appended[0]).toContain('1797141600000');
  });

  it('says nothing when a new migration is appended after everything the base already has', () => {
    const base = [entry(0, 1796624189353, '0000_init'), entry(1, 1796625072718, '0001_slice2')];
    const head = [...base, entry(2, 1796625072719, '0002_heavy_revanche')];
    expect(checkJournal(head, head.map((e) => file(e.tag)), { base })).toEqual([]);
  });

  it('catches an entry that was renumbered after production may have applied it', () => {
    const base = [entry(0, 1796624189353, '0000_init'), entry(1, 1796625072718, '0001_slice2')];
    const head = [entry(0, 1796624189353, '0000_init'), entry(7, 1796625072718, '0001_slice2')];
    const problems = checkJournal(head, head.map((e) => file(e.tag)), { base });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('0001_slice2');
    expect(problems[0]).toContain('idx 1');
    expect(problems[0]).toContain('idx 7');
  });

  it('says nothing about a journal whose entries only ever move forward', () => {
    const ordered = [
      entry(0, 1796624189353, '0000_init'),
      entry(1, 1796625072718, '0001_slice2'),
      entry(2, 1796625072719, '0002_heavy_revanche'),
    ];
    expect(checkJournal(ordered, ordered.map((e) => file(e.tag)))).toEqual([]);
  });
});

describe('a file and its journal entry must exist in both directions', () => {
  it('catches a migration file with no entry, because the runner reads the journal and not the directory', () => {
    const entries = [entry(0, 1796624189353, '0000_init')];
    const problems = checkJournal(entries, ['0000_init.sql', '0001_forgotten.sql']);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('drizzle/0001_forgotten.sql');
    expect(problems[0]).toContain('never runs');
  });

  it('catches an entry with no file, which fails the next deploy after the image is built', () => {
    const entries = [entry(0, 1796624189353, '0000_init'), entry(1, 1796625072718, '0001_missing')];
    const problems = checkJournal(entries, ['0000_init.sql']);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('0001_missing');
    expect(problems[0]).toContain('no drizzle/0001_missing.sql');
  });
});

describe('the repository as it stands', () => {
  it('passes only because the two known skips are named, so the guard is not failing everything', () => {
    const root = process.cwd();
    const journal = JSON.parse(readFileSync(join(root, 'drizzle', 'meta', '_journal.json'), 'utf8')) as {
      entries: JournalEntry[];
    };
    const files = readdirSync(join(root, 'drizzle')).filter((name) => name.endsWith('.sql'));
    expect(files.length).toBeGreaterThan(70);
    expect(journal.entries.length).toBeGreaterThan(70);
    expect(checkJournal(journal.entries, files, { knownSkipped: KNOWN_SKIPPED })).toEqual([]);
  });

  it('fails on that same repository without the exemption, which is the proof the exemption is doing the work', () => {
    const root = process.cwd();
    const journal = JSON.parse(readFileSync(join(root, 'drizzle', 'meta', '_journal.json'), 'utf8')) as {
      entries: JournalEntry[];
    };
    const files = readdirSync(join(root, 'drizzle')).filter((name) => name.endsWith('.sql'));
    const problems = checkJournal(journal.entries, files, { knownSkipped: [] });
    const named = problems.filter((problem) => problem.includes('skipped silently')).map((problem) => problem.split(' ')[0]);
    // Only 0031 breaks the ordering. 0052 is ordered correctly and can only be caught against history,
    // which is the append rule's job and the reason both rules exist.
    expect(named).toEqual(['drizzle/0031_influencer_groups.sql:']);
  });

  it('keeps the exemption list to the two files whose consequence is written down', () => {
    expect([...KNOWN_SKIPPED]).toEqual(['0031_influencer_groups', '0052_social_key_pool']);
  });
});
