/**
 * Child probe for the NOT-801 acceptance tests (D1/D2/D4). The parent test
 * spawns this with a hostile environment; the child normalizes like a test
 * runner would and reports what survived. One JSON object on stdout.
 *
 * Modes:
 * - `report`: normalize as `vitest.config.ts` does, re-scrub as a worker,
 *   assert the baseline, and print the surviving environment.
 * - `prod-override`: no normalization — simulates a daemon child spawned
 *   with the intentional `NODE_ENV=production` override (`start.ts`) and
 *   reports how path/dev-mode resolution sees it.
 * - `resolve-db <path>`: normalize, then resolve the DB path with `<path>`
 *   set explicitly, reporting whether the built guard rejected it.
 * - `setup-teardown`: normalize, run the real `global-setup.mjs`
 *   setup/teardown pair for the child's own suite, and report whether the
 *   suite was created and then removed again.
 *
 * Plain ESM: imports the built `@agent-deck/shared`/`backend` dists the
 * same way production children do.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  normalizeTestProcessEnv,
  scrubWorkerEnv,
  assertWorkerBaseline,
} from './test-env.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');

async function loadShared() {
  return import(pathToFileURL(path.join(ROOT, 'packages', 'shared', 'dist', 'index.js')).href);
}

async function loadBackendPaths() {
  return import(
    pathToFileURL(path.join(ROOT, 'packages', 'backend', 'dist', 'lib', 'paths.js')).href
  );
}

function snapshot() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      key.startsWith('AGENT_DECK_') ||
      key.startsWith('GIT_') ||
      key.startsWith('TMUX') ||
      ['NODE_ENV', 'HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'CODEX_HOME'].includes(
        key,
      )
    ) {
      env[key] = value;
    }
  }
  return {
    nodeEnv: process.env.NODE_ENV,
    home: process.env.HOME,
    env,
  };
}

async function modeReport() {
  normalizeTestProcessEnv('acceptance');
  scrubWorkerEnv();
  assertWorkerBaseline();
  console.log(JSON.stringify({ ok: true, ...snapshot() }));
}

async function modeProdOverride() {
  const shared = await loadShared();
  console.log(
    JSON.stringify({
      ok: true,
      nodeEnv: process.env.NODE_ENV ?? null,
      devMode: shared.isAgentDeckDevMode(),
      isTest: shared.isTestRunnerProcess(),
      home: shared.resolveAgentDeckHome(),
    }),
  );
}

async function modeResolveDb(raw) {
  normalizeTestProcessEnv('acceptance');
  process.env.AGENT_DECK_DB_PATH = raw;
  const { resolveDatabasePath } = await loadBackendPaths();
  try {
    const value = resolveDatabasePath();
    console.log(JSON.stringify({ ok: true, rejected: false, value }));
  } catch (error) {
    console.log(JSON.stringify({ ok: true, rejected: true, message: error?.message ?? '' }));
  }
}

async function modeSetupTeardown() {
  const { setup, teardown } = await import('./global-setup.mjs');
  normalizeTestProcessEnv('acceptance-d2');
  const suite = process.env.AGENT_DECK_HOME;
  await setup({ config: { root: path.join(ROOT, 'packages', 'cli') } });
  const existed = fs.existsSync(suite);
  await teardown();
  const removed = !fs.existsSync(suite);
  console.log(JSON.stringify({ ok: true, suite, existed, removed, ...snapshot() }));
}

const [mode, arg] = process.argv.slice(2);
try {
  if (mode === 'report') {
    await modeReport();
  } else if (mode === 'prod-override') {
    await modeProdOverride();
  } else if (mode === 'resolve-db') {
    await modeResolveDb(arg);
  } else if (mode === 'setup-teardown') {
    await modeSetupTeardown();
  } else {
    console.log(JSON.stringify({ ok: false, error: `unknown mode: ${mode}` }));
    process.exitCode = 2;
  }
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: error?.message ?? String(error) }));
  process.exitCode = 1;
}
