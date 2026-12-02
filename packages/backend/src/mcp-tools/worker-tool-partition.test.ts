import { describe, expect, it } from 'vitest';

import {
  mcpToolReadOnlyHint,
  WORKER_PROFILES,
  WORKER_READ_ONLY_HINT_MCP_TOOLS,
  WORKER_READONLY_ALLOW_MCP_TOOLS,
  type RunToolsProfile,
} from '../agent-run';
import { listToolNamesForProfile } from './register';

/**
 * NOT-669 repair: every registered Agent Deck MCP tool is classified in the
 * shared profile definition. Enforcement fails closed at runtime (an
 * unlisted tool is denied), and this test fails at authoring time —
 * registering a new tool without adding it to the allow or deny sets of
 * both profiles breaks the suite until it is classified.
 */
describe('worker tool partition (NOT-669 repair)', () => {
  it('every registered tool is allowed xor denied in both profiles', () => {
    // The legacy profile lists everything registered on an assigned
    // session; request_deck_assignment only exists on unassigned ones.
    const names = new Set([...listToolNamesForProfile('legacy'), 'request_deck_assignment']);
    expect(names.size).toBeGreaterThan(30);
    for (const profile of ['readonly', 'edit'] satisfies RunToolsProfile[]) {
      const { mcpAllowTools, mcpDenyTools } = WORKER_PROFILES[profile];
      for (const name of names) {
        const allowed = mcpAllowTools.includes(name);
        const denied = mcpDenyTools.includes(name);
        expect(
          allowed !== denied,
          `${profile} ${name}: allow=${allowed} deny=${denied} (classify it in profiles.ts)`,
        ).toBe(true);
      }
    }
  });

  it('readOnlyHint mirrors the readonly allow set and never covers a mutating tool (NOT-735 repair round 6)', () => {
    const names = new Set([...listToolNamesForProfile('legacy'), 'request_deck_assignment']);
    // Every hinted tool is readonly-allowed (no over-claim), and every
    // readonly-allowed tool except call_service_tool is hinted (no under-
    // claim) — the daemon advertisement cannot drift from the profile.
    for (const name of names) {
      const hintedReadonly = mcpToolReadOnlyHint('readonly', name);
      const readonlyAllowed = WORKER_READONLY_ALLOW_MCP_TOOLS.includes(name);
      expect(
        hintedReadonly,
        `${name}: hinted=${hintedReadonly} readonlyAllow=${readonlyAllowed}`,
      ).toBe(readonlyAllowed);
      if (hintedReadonly) {
        expect(WORKER_READ_ONLY_HINT_MCP_TOOLS.includes(name) || name === 'call_service_tool').toBe(true);
      }
      // A readonly-denied tool is never hinted under any session kind, so
      // a future mutating tool cannot slip into the hint set.
      if (!readonlyAllowed) {
        expect(mcpToolReadOnlyHint('readonly', name), `readonly ${name}`).toBe(false);
        expect(mcpToolReadOnlyHint('edit', name), `edit ${name}`).toBe(false);
        expect(mcpToolReadOnlyHint(null, name), `leader ${name}`).toBe(false);
      }
    }
  });
});
