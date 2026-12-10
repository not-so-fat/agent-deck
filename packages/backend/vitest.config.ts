import path from 'node:path';
import { defineConfig } from 'vitest/config';
import { normalizeTestProcessEnv } from '../../scripts/vitest/test-env.mjs';

// Deterministic baseline (NOT-801 D1/D2): NODE_ENV=test, inherited
// AGENT_DECK_*/Git/tmux overrides scrubbed, suite-owned HOME/XDG/client
// roots, an isolated store, and unreachable deck ports.
const testEnv = normalizeTestProcessEnv('backend', {
  AGENT_DECK_MCP_SKIP_DECK_HEADER: '1',
  AGENT_DECK_MCP_SKIP_ADMIN_CHECK: '1',
});

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    // These are integration-weight tests — real SQLite files, real store
    // writes, real HTTP servers — not unit tests. vitest's 5s default is
    // calibrated for the latter and leaves no headroom on a 2-core CI runner
    // that runs this suite ~10x slower than a dev laptop.
    testTimeout: 20000,
    hookTimeout: 20000,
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
