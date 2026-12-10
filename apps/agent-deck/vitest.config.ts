import path from 'node:path'
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import { normalizeTestProcessEnv } from '../../scripts/vitest/test-env.mjs'

// Deterministic baseline (NOT-801 D1/D2): NODE_ENV=test, inherited
// AGENT_DECK_*/Git/tmux overrides scrubbed, suite-owned HOME/XDG/client
// roots, an isolated store, and unreachable deck ports.
const testEnv = normalizeTestProcessEnv('web')

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
    dedupe: ["react", "react-dom"],
  },
  test: {
    environment: 'jsdom',
    setupFiles: [path.resolve(__dirname, '../../scripts/vitest/setup.mjs'), './src/test/setup.ts'],
    globalSetup: [path.resolve(__dirname, '../../scripts/vitest/global-setup.mjs')],
    env: testEnv,
    globals: true,
  },
})
