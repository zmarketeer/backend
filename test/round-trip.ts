/**
 * The round-trip harness: send a value, read it back, and fail when it did not survive.
 *
 * Three fields rendered, saved without an error, and did not persist in one evening - a deadline on the
 * campaign edit screen, a budget on a live campaign, and a budget in the create wizard. Two static checks
 * were tried and both are blind to the class: "is the field mentioned in the module" passes #433's own bug,
 * because the field was in the create path and the read and only missing from update; "is the field in a
 * `.set({...})`" flags every field, because the writes are conditional spreads and raw SQL.
 *
 * So this asks the only question that can be answered: put a distinctive value in, read it out, compare.
 * It is deliberately generic - an entity describes how to create, read and patch itself, and the harness
 * does the rest - because a campaign-only version would repeat the mistake the first guard made: one
 * entity, half the question, and the same argument again for the next entity a week later.
 */

/** One field that did not survive its round trip. */
export type Finding = {
  field: string;
  /** Which path lost it: the create call or the patch call. */
  path: 'create' | 'update';
  expected: unknown;
  actual: unknown;
  /** What the caller saw: the status of the write, so a silent 200 is distinguishable from a refusal. */
  status: number;
};

/** How one entity is created, read back and edited. */
export type RoundTripEntity = {
  /** The entity's name, used in failure messages. */
  name: string;
  /** A payload that creates a valid row. Every field under test is derived from this by mutation. */
  base: Record<string, unknown>;
  /** Fields to round-trip through creation. Each is mutated on its own, everything else held at base. */
  createFields: string[];
  /** Fields to round-trip through an update of an existing row. */
  updateFields: string[];
  create: (payload: Record<string, unknown>) => Promise<{ status: number; body: any }>;
  read: (id: string) => Promise<any>;
  patch: (id: string, payload: Record<string, unknown>) => Promise<{ status: number; body: any }>;
  /** Field names the read does not return, with the reason. Asserted non-empty so the list stays honest. */
  notReadBack?: Record<string, string>;
  /** Fields whose value cannot be compared with `!==` (objects, arrays of objects), with the reason. */
  notComparable?: Record<string, string>;
  /**
   * The name the read returns a field under, when the API accepts it as one name and answers it as another.
   *
   * A payment takes `method` and answers `fundingSource`; without this the harness would compare a value
   * with `undefined` and report a miss that is only a rename, which is the kind of false finding that gets
   * a guard switched off.
   */
  readAs?: Record<string, string>;
};

const DAY = 24 * 60 * 60 * 1000;

/**
 * A value that is unmistakably different from the base one, of the same shape.
 *
 * Distinctive rather than random: a value the entity could plausibly already hold proves nothing, and a
 * random one makes a failing diff unreadable. Each mutation is visible in the failure message.
 */
export function distinct(value: unknown): unknown {
  if (typeof value === 'number') return value + 7;
  if (typeof value === 'boolean') return !value;
  if (typeof value === 'string') {
    // A date keeps its shape and moves by three days; anything else gets a marker prefix that cannot be
    // produced by the product itself.
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return new Date(new Date(value).getTime() + 3 * DAY).toISOString().slice(0, 10);
    if (/^https?:\/\//.test(value)) return value.replace('https://', 'https://rt-');
    return `rt-${value}`.slice(0, 120);
  }
  if (Array.isArray(value)) return [...value, 'rt-marker'];
  return value;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The field name the read answers under, which is the field's own name unless the entity renames it. */
const readField = (entity: RoundTripEntity, field: string): string => entity.readAs?.[field] ?? field;

/**
 * Runs every field of one entity through create-then-read and patch-then-read.
 *
 * Returns findings rather than throwing, so a spec can assert on the whole list at once and print it in
 * one failure: the point of the first run is to see the size of the problem, not to stop at the first field.
 */
export async function roundTrip(entity: RoundTripEntity): Promise<Finding[]> {
  const findings: Finding[] = [];

  for (const field of entity.createFields) {
    if (entity.notReadBack?.[field] || entity.notComparable?.[field]) continue;
    const payload = { ...entity.base, [field]: distinct(entity.base[field]) };
    const created = await entity.create(payload);
    if (created.status >= 300) {
      findings.push({ field, path: 'create', expected: payload[field], actual: `create refused (${created.status})`, status: created.status });
      continue;
    }
    const read = await entity.read(created.body.id);
    const readBack = read?.[readField(entity, field)];
    if (!same(readBack, payload[field])) {
      findings.push({ field, path: 'create', expected: payload[field], actual: readBack, status: created.status });
    }
  }

  for (const field of entity.updateFields) {
    if (entity.notReadBack?.[field] || entity.notComparable?.[field]) continue;
    // The row being edited is created from the base payload, so the patched value is compared against a
    // value the row really holds - an update that writes nothing shows up as the base value coming back.
    const created = await entity.create(entity.base);
    if (created.status >= 300) {
      findings.push({ field, path: 'update', expected: 'a created row to patch', actual: `create refused (${created.status})`, status: created.status });
      continue;
    }
    const target = distinct(entity.base[field]);
    const patched = await entity.patch(created.body.id, { [field]: target });
    const read = await entity.read(created.body.id);
    const readBack = read?.[readField(entity, field)];
    if (!same(readBack, target)) {
      findings.push({ field, path: 'update', expected: target, actual: readBack, status: patched.status });
    }
  }

  return findings;
}

/** A failure message that names every field and both paths, in the order the harness found them. */
export function describeFindings(entity: string, findings: Finding[]): string {
  if (findings.length === 0) return `${entity}: every field survived its round trip`;
  return [
    `${entity}: ${findings.length} field(s) did not survive their round trip`,
    ...findings.map((f) => `  ${f.path.padEnd(6)} ${f.field}: sent ${JSON.stringify(f.expected)}, read back ${JSON.stringify(f.actual)} (write status ${f.status})`),
  ].join('\n');
}
