import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // A test's own work gets 30s, and the hooks that build the app and seed the demo get two minutes:
  // those hooks create the schema and seed 200+ influencers, and ten seconds (vitest's default) is not
  // enough when two suites share a runner. That budget is what failed as HookTimeoutError, not the code.
  test: {
    globals: true,
    environment: 'node',
    include: ['test/**/*.spec.ts', 'src/**/*.spec.ts'],
    globalSetup: ['./test/global-setup.ts'],
    testTimeout: 30000,
    hookTimeout: 120000,
  },
  plugins: [swc.vite({ module: { type: 'es6' } })],
});
