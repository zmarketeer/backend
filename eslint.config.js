import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';

export default tseslint.config(
  { ignores: ['dist/**', 'drizzle/**', 'node_modules/**', 'openapi.json'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node } },
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      // False positive: values consumed inside decorators look unused to this rule.
      'no-useless-assignment': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    // The one part of the guard skills that can be checked by a machine.
    //
    // `test-guard` says a stub assertion must pin its argument, because `toHaveBeenCalled()` alone passes
    // when the call carries the wrong thing and is exactly the assertion that lets a broken feature ship
    // with a green suite. `expect.any(String)` is the same hole wearing a type: it proves the shape of an
    // argument and nothing about its value, which is how a message body can be asserted as "some string"
    // and a wrong one still passes.
    //
    // Warnings, not errors, and deliberately not a refactor: the point is that the count is visible and
    // goes down, not that every existing call site is rewritten in one afternoon. The other twenty-three
    // imperatives in the guard skills are judgement, and a rule that half-checks them would teach people
    // to ignore the linter.
    files: ['test/**/*.ts', 'src/**/*.spec.ts'],
    rules: {
      'no-restricted-syntax': [
        'warn',
        {
          selector: "CallExpression[callee.object.name='expect'][callee.property.name='any']",
          message: 'expect.any(...) pins the type, not the value. Assert the value, or state in the PR body why the type is all that can be pinned.',
        },
        {
          selector: "CallExpression[callee.object.name='expect'][callee.property.name='anything']",
          message: 'expect.anything() pins nothing. Assert the value, or state in the PR body why nothing can be pinned.',
        },
        {
          selector: "CallExpression[callee.property.name='toHaveBeenCalled'][arguments.length=0]",
          message: 'toHaveBeenCalled() with no argument check passes on the wrong call. Use toHaveBeenCalledWith(...), or toHaveBeenCalledTimes(n) when the count is the claim.',
        },
      ],
    },
  },
);
