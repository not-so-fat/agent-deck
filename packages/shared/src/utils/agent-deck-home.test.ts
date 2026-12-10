import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertTestOwnedPath,
  isOuterHomeEscape,
  isUnderStoreRoot,
  realAgentDeckHome,
  resolveAgentDeckHome,
} from './agent-deck-home';

/**
 * Restore `saved` key-wise. Never reassign `process.env` wholesale: the
 * replacement is a plain object, so later assignments (notably `TMPDIR`)
 * no longer reach the real environ that `os.tmpdir()` reads.
 */
function restoreEnv(saved: Record<string, string | undefined>): void {
  for (const name of Object.keys(process.env)) {
    if (!(name in saved)) {
      delete process.env[name];
    }
  }
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
}

describe('resolveAgentDeckHome under a test runner', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    delete process.env.AGENT_DECK_HOME;
    delete process.env.AGENT_DECK_DEV;
    delete process.env.AGENT_DECK_ALLOW_REAL_HOME_IN_TESTS;
  });

  afterEach(() => {
    restoreEnv(originalEnv);
  });

  it('refuses to fall back to the real store', () => {
    expect(() => resolveAgentDeckHome()).toThrow(/Refusing to use the real Agent Deck store/);
  });

  it('refuses the dev subdir of the real store', () => {
    process.env.AGENT_DECK_DEV = '1';
    expect(() => resolveAgentDeckHome()).toThrow(/Refusing to use the real Agent Deck store/);
  });

  it('refuses an AGENT_DECK_HOME pointed at the real store', () => {
    process.env.AGENT_DECK_HOME = path.join(realAgentDeckHome(), 'dev');
    expect(() => resolveAgentDeckHome()).toThrow(/Refusing to use the real Agent Deck store/);
  });

  it('allows an isolated AGENT_DECK_HOME', () => {
    const home = path.join(os.tmpdir(), 'agent-deck-home-spec');
    process.env.AGENT_DECK_HOME = home;
    expect(resolveAgentDeckHome()).toBe(home);
  });

  it('allows the real store only behind the explicit opt-out', () => {
    process.env.AGENT_DECK_ALLOW_REAL_HOME_IN_TESTS = '1';
    expect(resolveAgentDeckHome()).toBe(realAgentDeckHome());
  });
});

describe('isUnderStoreRoot', () => {
  // The store root is routinely a symlink into a git-synced tree, so a lexical-only
  // check would let a realpath of it — or a link pointing back at it — look isolated.
  // Both sides live in tmp here: the real ~/.agent-deck is never read or created.
  let dir: string;
  let root: string;
  let link: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-root-spec-'));
    root = path.join(dir, 'store');
    link = path.join(dir, 'link-to-store');
    fs.mkdirSync(path.join(root, 'decks'), { recursive: true });
    fs.symlinkSync(root, link);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('matches the root itself and paths inside it', () => {
    expect(isUnderStoreRoot(root, root)).toBe(true);
    expect(isUnderStoreRoot(path.join(root, 'decks'), root)).toBe(true);
  });

  it('matches a symlink that resolves to the root', () => {
    expect(isUnderStoreRoot(link, root)).toBe(true);
    expect(isUnderStoreRoot(path.join(link, 'decks'), root)).toBe(true);
  });

  it('matches the root when the root itself is the symlink', () => {
    expect(isUnderStoreRoot(root, link)).toBe(true);
  });

  it('does not match an unrelated directory', () => {
    expect(isUnderStoreRoot(path.join(dir, 'elsewhere'), root)).toBe(false);
  });

  it('falls back to a lexical compare for a path that does not exist yet', () => {
    const missing = path.join(dir, 'not-created');
    expect(isUnderStoreRoot(path.join(missing, 'decks'), missing)).toBe(true);
    expect(isUnderStoreRoot(path.join(dir, 'other'), missing)).toBe(false);
  });

  it('matches a missing leaf beneath a symlinked directory (NOT-801 repair round 3)', () => {
    const missing = path.join(link, 'missing.db');
    expect(fs.existsSync(missing)).toBe(false);
    expect(isUnderStoreRoot(missing, root)).toBe(true);
    expect(isUnderStoreRoot(missing, path.join(dir, 'elsewhere'))).toBe(false);
  });
});

describe('outer operator HOME escapes (NOT-801 D1/D2)', () => {
  const originalEnv = { ...process.env };
  const tmpRoots: string[] = [];

  afterEach(() => {
    restoreEnv(originalEnv);
    for (const root of tmpRoots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  function makeOuterHome(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-outer-'));
    tmpRoots.push(root);
    process.env.AGENT_DECK_TEST_OUTER_HOME = root;
    return root;
  }

  it('flags paths under a fake outer HOME, but not suite siblings', () => {
    const outer = makeOuterHome();
    const sibling = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-suite-'));
    tmpRoots.push(sibling);
    expect(isOuterHomeEscape(path.join(outer, '.agent-deck', 'run.json'))).toBe(true);
    expect(isOuterHomeEscape(outer)).toBe(true);
    expect(isOuterHomeEscape(sibling)).toBe(false);
    expect(isOuterHomeEscape(path.join(sibling, 'agent_deck.db'))).toBe(false);
  });

  it('flags a symlink that resolves into the outer HOME', () => {
    const outer = makeOuterHome();
    const canary = path.join(outer, 'canary.db');
    fs.writeFileSync(canary, 'canary\n', 'utf8');
    const linkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-link-'));
    tmpRoots.push(linkDir);
    const link = path.join(linkDir, 'agent_deck.db');
    fs.symlinkSync(canary, link);
    expect(isOuterHomeEscape(link)).toBe(true);
    expect(fs.readFileSync(canary, 'utf8')).toBe('canary\n');
  });

  it('flags a missing leaf beneath a directory symlink into the outer HOME', () => {
    const outer = makeOuterHome();
    const linkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-linkdir-'));
    tmpRoots.push(linkDir);
    const link = path.join(linkDir, 'store-link');
    fs.symlinkSync(outer, link);
    // Lexically a tmpdir path — but the parent resolves into the operator
    // HOME, where a later writer would create the leaf.
    const missing = path.join(link, 'missing.db');
    expect(fs.existsSync(missing)).toBe(false);
    expect(isOuterHomeEscape(missing)).toBe(true);
    delete process.env.AGENT_DECK_ALLOW_REAL_HOME_IN_TESTS;
    expect(() => assertTestOwnedPath('AGENT_DECK_DB_PATH', missing)).toThrow(/outer operator HOME/);
    expect(fs.existsSync(missing)).toBe(false);
  });

  it('is inert without a recorded outer HOME', () => {
    delete process.env.AGENT_DECK_TEST_OUTER_HOME;
    expect(isOuterHomeEscape(path.join(os.tmpdir(), 'whatever'))).toBe(false);
  });

  it('carves tmpdir storage out when TMPDIR nests under a real HOME', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-realhome-'));
    tmpRoots.push(home);
    const tmp = path.join(home, 'tmp');
    fs.mkdirSync(tmp, { recursive: true });
    process.env.AGENT_DECK_TEST_OUTER_HOME = home;
    const savedTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = tmp;
    try {
      // Suite storage under the nested tmpdir is test-owned …
      expect(isOuterHomeEscape(path.join(tmp, 'agent-deck-test-x'))).toBe(false);
      // … while the operator store next to it is not.
      expect(isOuterHomeEscape(path.join(home, '.agent-deck'))).toBe(true);
    } finally {
      if (savedTmpdir === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = savedTmpdir;
      }
    }
  });

  it('resolveAgentDeckHome rejects a store override under the outer HOME', () => {
    const outer = makeOuterHome();
    delete process.env.AGENT_DECK_ALLOW_REAL_HOME_IN_TESTS;
    process.env.AGENT_DECK_HOME = path.join(outer, '.agent-deck');
    expect(() => resolveAgentDeckHome()).toThrow(/outer operator/);
  });

  it('assertTestOwnedPath rejects outside-tmpdir paths and honors the bypass', () => {
    makeOuterHome();
    delete process.env.AGENT_DECK_ALLOW_REAL_HOME_IN_TESTS;
    const outside = path.join(path.sep, 'agent-deck-canary-outside-tmpdir');
    expect(() => assertTestOwnedPath('AGENT_DECK_DB_PATH', outside)).toThrow(
      /outside test-owned storage/,
    );
    expect(fs.existsSync(outside)).toBe(false);
    const owned = path.join(os.tmpdir(), 'agent-deck-owned.db');
    expect(assertTestOwnedPath('AGENT_DECK_DB_PATH', owned)).toBe(owned);
    process.env.AGENT_DECK_ALLOW_REAL_HOME_IN_TESTS = '1';
    expect(assertTestOwnedPath('AGENT_DECK_DB_PATH', outside)).toBe(outside);
  });
});
