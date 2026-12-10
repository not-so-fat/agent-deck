import path from 'path';
import fs from 'fs';
import { assertTestOwnedPath, isAgentDeckDevMode, resolveAgentDeckHome } from '@agent-deck/shared';

export { isAgentDeckDevMode, resolveAgentDeckHome };

/** Browser URL for the dashboard (OAuth return, docs). Bundled UI uses the API origin; dev uses Vite :3000. */
export function resolveDashboardOrigin(): string {
  if (process.env.AGENT_DECK_DASHBOARD_URL?.trim()) {
    return process.env.AGENT_DECK_DASHBOARD_URL.trim().replace(/\/$/, '');
  }

  const uiDist = process.env.AGENT_DECK_UI_DIST?.trim();
  // Guard before the existsSync: a hostile override must be rejected before
  // any I/O touches it (NOT-801 D1).
  if (uiDist && fs.existsSync(assertTestOwnedPath('AGENT_DECK_UI_DIST', uiDist))) {
    const host = process.env.HOST ?? '127.0.0.1';
    const port = process.env.PORT ?? '8000';
    return `http://${host}:${port}`;
  }

  return 'http://localhost:3000';
}

export function resolveDatabasePath(): string {
  const override = process.env.AGENT_DECK_DB_PATH?.trim();
  if (override) {
    // Guard before any open: out-of-scope overrides are rejected here, not
    // when SQLite first touches the file (NOT-801 D1).
    return assertTestOwnedPath('AGENT_DECK_DB_PATH', override);
  }

  // Legacy monorepo escape hatch — prefer AGENT_DECK_DEV + ~/.agent-deck/dev.
  if (process.env.AGENT_DECK_USE_CWD_DB === '1' || process.env.AGENT_DECK_USE_CWD_DB === 'true') {
    // In tests this would create agent_deck.db in the checkout: reject it
    // unless the test explicitly bypassed for default-resolution assertions.
    return assertTestOwnedPath(
      'AGENT_DECK_USE_CWD_DB',
      path.resolve(process.cwd(), 'agent_deck.db'),
    );
  }

  return path.join(resolveAgentDeckHome(), 'agent_deck.db');
}
