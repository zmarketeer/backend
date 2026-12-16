import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The list of required variables must be the schema's list, not a copy somebody remembered to update.
 *
 * `deploy/required-env.json` is what `scripts/check-prod-config.mjs` asks the production environment for
 * before a merge. If a key becomes required in `src/config.ts` and nobody adds it here, the gate keeps
 * passing on the exact class it exists to catch - a required variable that production does not have.
 * So this reads the schema and compares.
 *
 * The parser is deliberately simple and the schema is written to suit it: one key per line, `KEY: z...`,
 * and "required" means no `.default(` and no `.optional()`. A key written in a shape this cannot read
 * would vanish from both sides of the comparison, which is why the third test pins the three keys that
 * must never disappear from the list.
 */

const root = process.cwd();

function requiredFromSchema(): string[] {
  const source = readFileSync(join(root, 'src/config.ts'), 'utf8');
  const start = source.indexOf('const schema = z.object({');
  expect(start, 'the schema moved; this check needs updating with it').toBeGreaterThan(-1);
  const body = source.slice(start, source.indexOf('\n});', start));
  const entries = body.matchAll(/^ {2}([A-Z][A-Z0-9_]*):\s*(z\.[\s\S]*?)(?=^ {2}[A-Z][A-Z0-9_]*:|\n\}\);?)/gm);
  const required: string[] = [];
  for (const [, key, expression] of entries) {
    if (expression.includes('.default(') || expression.includes('.optional()')) continue;
    required.push(key);
  }
  return required.sort();
}

describe('the pre-merge production configuration gate', () => {
  it('asks for exactly the keys the schema refuses to boot without', () => {
    const listed = (
      JSON.parse(readFileSync(join(root, 'deploy/required-env.json'), 'utf8')) as { keys: string[] }
    ).keys.sort();
    expect(listed).toEqual(requiredFromSchema());
  });

  it('still names the variable whose absence took the api down for 28 minutes', () => {
    const listed = JSON.parse(readFileSync(join(root, 'deploy/required-env.json'), 'utf8')) as { keys: string[] };
    expect(listed.keys).toContain('WHATSAPP_CREDENTIAL_KEY');
    expect(listed.keys).toContain('JWT_SECRET');
    expect(listed.keys).toContain('DATABASE_URL');
  });

  it('is wired into the deploy workflow before the image is built', () => {
    const workflow = readFileSync(join(root, '.github/workflows/deploy.yml'), 'utf8');
    expect(workflow).toContain('scripts/check-prod-config.mjs');
  });
});

describe('reading the production scope', () => {
  // The CI token is scoped: Coolify returns the variable rows but blanks their values. Treating a masked
  // value as an empty one failed every run on a working token, and a gate that cries wolf gets switched off.
  it('checks presence when the token cannot read values, and emptiness when it can', async () => {
    const { evaluate } = (await import('../scripts/check-prod-config.mjs')) as {
      evaluate: (
        envs: { key: string; value: string | null; is_preview: boolean }[],
        required: string[],
      ) => { problems: string[]; valuesReadable: boolean };
    };
    const required = ['DATABASE_URL', 'JWT_SECRET'];

    // Values masked: only absence is evidence.
    const masked = evaluate(
      [
        { key: 'DATABASE_URL', value: '', is_preview: false },
        { key: 'JWT_SECRET', value: '', is_preview: false },
      ],
      required,
    );
    expect(masked.valuesReadable).toBe(false);
    expect(masked.problems).toEqual([]);

    // A key in the preview scope only is exactly the 14 December failure, and is still caught.
    const previewOnly = evaluate(
      [
        { key: 'DATABASE_URL', value: '', is_preview: false },
        { key: 'JWT_SECRET', value: '', is_preview: true },
      ],
      required,
    );
    expect(previewOnly.problems).toEqual(['JWT_SECRET is not in the production scope']);

    // Values readable: an empty required key is a real empty key.
    const readable = evaluate(
      [
        { key: 'DATABASE_URL', value: 'postgres://x', is_preview: false },
        { key: 'JWT_SECRET', value: '', is_preview: false },
      ],
      required,
    );
    expect(readable.valuesReadable).toBe(true);
    expect(readable.problems).toEqual(['JWT_SECRET is in the production scope but empty']);
  });
});
