/**
 * NOT-801 D1 hostile-launch probe: runs as the *only* spec of a child
 * `vitest run` launched under a hostile outer environment (see
 * `packages/cli/src/test-isolation/d1-env.test.ts`, "hostile root and
 * package launches"). It asserts the worker baseline from inside the real
 * runner/config/global-setup chain — forged `AGENT_DECK_TEST_ROOT`
 * included — so it proves actual launch behavior, not a helper. It also
 * runs in normal suites, where it passes trivially.
 *
 * Kept identical in every package (cli/shared/backend); each package's
 * launch test runs its own copy.
 */
import { describe, expect, it } from 'vitest';
import os from 'node:os';
import path from 'node:path';

import {
  DEBUG_PASSTHROUGH_ENV_VARS,
  PACKAGE_FIXTURE_EXTRA_ENV_VARS,
  TEST_ENV_INVENTORY,
  TEST_OWNED_ENV_VARS,
} from '../../../../scripts/vitest/test-env.mjs';

describe('D1 hostile-launch probe (worker baseline)', () => {
  it('starts from the prescribed baseline', () => {
    expect(process.env.NODE_ENV).toBe('test');

    const home = process.env.AGENT_DECK_HOME as string;
    expect(home).toBeTruthy();
    // Freshly minted suite root — never a forged marker: those live under
    // the canary root (wrong parent) with the wrong basename.
    expect(path.dirname(path.resolve(home))).toBe(path.resolve(os.tmpdir()));
    expect(path.basename(home).startsWith('agent-deck-test-')).toBe(true);
    expect(home).not.toContain('forged');
    expect(process.env.AGENT_DECK_TEST_ROOT).toBe(home);
    expect(process.env.AGENT_DECK_TEST_RUN_TOKEN).toBeTruthy();

    // Unreachable defaults: no worker may reach the operator's deck.
    expect(process.env.AGENT_DECK_BACKEND_PORT).toBe('0');
    expect(process.env.AGENT_DECK_MCP_PORT).toBe('0');

    // Suite-owned HOME and config roots.
    expect(process.env.HOME).toBe(path.join(home, 'home'));
    expect(process.env.XDG_CONFIG_HOME).toBe(path.join(home, 'home', '.config'));
    expect(process.env.XDG_DATA_HOME).toBe(path.join(home, 'home', '.local', 'share'));
    expect(process.env.XDG_CACHE_HOME).toBe(path.join(home, 'home', '.cache'));
    expect(process.env.CODEX_HOME).toBe(path.join(home, 'home', '.codex'));
    expect(process.env.TMUX_TMPDIR).toBe(path.join(home, 'tmux'));

    // Git and tmux overrides are gone.
    expect(Object.keys(process.env).filter((name) => name.startsWith('GIT_'))).toEqual([]);
    expect(process.env.TMUX).toBeUndefined();
    expect(process.env.TMUX_PANE).toBeUndefined();

    // The whole inventory is gone except fixture-owned names, per-package
    // extras, and exact-'1' debug flags.
    const allowed = new Set([
      ...TEST_OWNED_ENV_VARS,
      ...PACKAGE_FIXTURE_EXTRA_ENV_VARS,
      ...DEBUG_PASSTHROUGH_ENV_VARS,
    ]);
    for (const name of TEST_ENV_INVENTORY) {
      if (allowed.has(name)) {
        continue;
      }
      expect(process.env[name], `${name} survived the scrub`).toBeUndefined();
    }
    for (const name of DEBUG_PASSTHROUGH_ENV_VARS) {
      const value = process.env[name];
      if (value !== undefined) {
        expect(value).toBe('1');
      }
    }

    // No canary or forged value survives anywhere except the outer-root
    // recordings (which name the hostile roots precisely so the guards can
    // reject escapes back into them).
    for (const [name, value] of Object.entries(process.env)) {
      if (!name.startsWith('AGENT_DECK_') || name.startsWith('AGENT_DECK_TEST_OUTER_')) {
        continue;
      }
      expect(String(value)).not.toContain('canary');
      expect(String(value)).not.toContain('forged');
    }
    expect(process.env.HOME as string).not.toContain('forged');
    expect(process.env.AGENT_DECK_TEST_OUTER_HOME).toBeTruthy();
  });
});
