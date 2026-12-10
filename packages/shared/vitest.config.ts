import path from 'node:path';
import { defineConfig } from 'vitest/config';
import { normalizeTestProcessEnv } from '../../scripts/vitest/test-env.mjs';

// Deterministic baseline (NOT-801 D1/D2): NODE_ENV=test, inherited
// AGENT_DECK_*/Git/tmux overrides scrubbed, suite-owned HOME/XDG/client
// roots, an isolated store, and unreachable deck ports.
const testEnv = normalizeTestProcessEnv('shared');

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    globalSetup: [path.resolve(__dirname, '../../scripts/vitest/global-setup.mjs')],
    setupFiles: [path.resolve(__dirname, '../../scripts/vitest/setup.mjs')],
    env: testEnv,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: [
        'node_modules/',
        'dist/',
        '**/*.d.ts',
        '**/*.test.ts',
        '**/*.spec.ts',
      ],
    },
  },
});
