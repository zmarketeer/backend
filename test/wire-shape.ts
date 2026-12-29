import { z } from 'zod';

/**
 * What a route sent against what its schema promised, in both directions.
 *
 * The response schema in this project is the published document, not a runtime filter: nothing serializes the
 * handler's return value against it. So the two can disagree in either direction, and both are bugs of a
 * different kind:
 *
 * - **Sent but undeclared** - a value reaches a client the document never promised, which is how `religion`
 *   travelled to brands for sixteen days while the schema's own comment said no advertiser-facing read exposes
 *   it. A generated client cannot see it, so nobody notices it is there.
 * - **Declared but never sent** - the document promises a field the route does not return, which is the #657
 *   shape: a client believes in a value that is always undefined.
 *
 * The comparison walks both sides: objects by key, arrays by their first element. Anything it cannot walk - a
 * union, a record, a primitive - is skipped rather than guessed at, because a checker that invents a shape would
 * report bugs that are not there.
 */
export type WireDiff = { undeclared: string[]; unsent: string[] };

export function wireDiff(schema: z.ZodTypeAny, body: unknown, path = ''): WireDiff {
  const out: WireDiff = { undeclared: [], unsent: [] };
  walk(schema, body, path, out);
  return out;
}

/** Throws with every disagreement in one message, so a failure names the whole list rather than the first. */
export function expectWireMatches(schema: z.ZodTypeAny, body: unknown, label = 'response'): void {
  const diff = wireDiff(schema, body);
  if (diff.undeclared.length === 0 && diff.unsent.length === 0) return;
  const lines = [
    `${label} disagrees with its declared schema:`,
    ...diff.undeclared.map((p) => `  sent but undeclared: ${p}`),
    ...diff.unsent.map((p) => `  declared but not sent: ${p}`),
  ];
  throw new Error(lines.join('\n'));
}

/**
 * Zod 4 names the kind on `_def.type`; the 3.x `typeName` strings are gone, and reading the old key is how a
 * checker turns into a no-op that reports every route clean. The wrapper kinds are unwrapped because a nullable
 * or optional object is still an object, and a comparison that stopped there would skip most of the API.
 */
function kindOf(schema: any): string | undefined {
  return schema?._def?.type;
}

function unwrap(schema: z.ZodTypeAny): z.ZodTypeAny {
  let s: any = schema;
  for (;;) {
    const kind = kindOf(s);
    if (kind === 'optional' || kind === 'nullable' || kind === 'default' || kind === 'readonly' || kind === 'nonoptional') {
      s = s._def.innerType;
      continue;
    }
    if (kind === 'pipe') {
      s = s._def.in;
      continue;
    }
    if (kind === 'lazy') {
      s = s._def.getter();
      continue;
    }
    return s as z.ZodTypeAny;
  }
}

function walk(schema: z.ZodTypeAny, body: unknown, path: string, out: WireDiff): void {
  const s = unwrap(schema) as any;
  if (body === null || body === undefined) return;

  if (kindOf(s) === 'array') {
    if (!Array.isArray(body) || body.length === 0) return;
    walk(s._def.element, body[0], `${path}[]`, out);
    return;
  }

  if (kindOf(s) !== 'object') return;

  const shape = typeof s._def.shape === 'function' ? s._def.shape() : s._def.shape;
  const declared = Object.keys(shape);
  const sent = Object.keys(body as Record<string, unknown>);

  for (const key of sent) {
    if (!declared.includes(key)) out.undeclared.push(`${path}.${key}`);
  }
  for (const key of declared) {
    if (!sent.includes(key)) out.unsent.push(`${path}.${key}`);
    else walk(shape[key], (body as Record<string, unknown>)[key], `${path}.${key}`, out);
  }
}
