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
