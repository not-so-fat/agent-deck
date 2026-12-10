import fs from 'node:fs';
import path from 'node:path';

import { assertTestOwnedPath } from '@agent-deck/shared';

/** npm package root for @agent-deck/cli (dist/ → package root). */
export function getCliPackageRoot(): string {
  return path.join(__dirname, '..');
}

export function resolveBackendRoot(): string {
  const mainEntry = require.resolve('@agent-deck/backend', {
    paths: [getCliPackageRoot()],
  });
  return path.join(path.dirname(mainEntry), '..');
}

export function resolveBackendEntry(name: 'index' | 'mcp-index'): string {
  const root = resolveBackendRoot();
  const distPath = path.join(root, 'dist', `${name}.js`);
  if (!fs.existsSync(distPath)) {
    throw new Error(
      `Backend build not found at ${distPath}. Run npm run build in the repo root.`,
    );
  }
  return distPath;
}

export function resolveUiDist(): string | undefined {
  if (process.env.AGENT_DECK_UI_DIST?.trim()) {
    // Guard before the existsSync: a hostile override must be rejected before
    // any I/O touches it (NOT-801 D1).
    const custom = assertTestOwnedPath('AGENT_DECK_UI_DIST', process.env.AGENT_DECK_UI_DIST);
    return fs.existsSync(custom) ? custom : undefined;
  }

  const bundled = path.join(resolveBackendRoot(), 'static-ui');
  return fs.existsSync(bundled) ? bundled : undefined;
}
