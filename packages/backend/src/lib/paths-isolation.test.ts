/**
 * NOT-801 D1: DB and UI-dist overrides outside test-owned storage are
 * rejected before any I/O — including through symlinks into a fake
 * operator HOME. The canary files below prove no byte was read or written.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveDatabasePath, resolveDashboardOrigin } from './paths';

const OUTER_HOME_ENV = 'AGENT_DECK_TEST_OUTER_HOME';

const saved = new Map<string, string | undefined>();
const tmpRoots: string[] = [];

function saveEnv(...names: string[]): void {
  for (const name of names) {
    if (!saved.has(name)) {
      saved.set(name, process.env[name]);
    }
  }
}

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  saved.clear();
  for (const root of tmpRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** A fake operator HOME (acceptance layout: a tmpdir dir of its own). */
function makeOuterHome(): { root: string; canaryDb: string; bytes: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-d1-outer-'));
  tmpRoots.push(root);
  const canaryDb = path.join(root, 'canary.db');
  const bytes = 'canary-bytes\n';
  fs.writeFileSync(canaryDb, bytes, 'utf8');
  return { root, canaryDb, bytes };
}

function useOuterHome(root: string): void {
  saveEnv(OUTER_HOME_ENV);
  process.env[OUTER_HOME_ENV] = root;
}

function setDbPath(value: string): void {
  saveEnv('AGENT_DECK_DB_PATH', 'AGENT_DECK_USE_CWD_DB', 'AGENT_DECK_ALLOW_REAL_HOME_IN_TESTS');
  process.env.AGENT_DECK_DB_PATH = value;
  delete process.env.AGENT_DECK_USE_CWD_DB;
  delete process.env.AGENT_DECK_ALLOW_REAL_HOME_IN_TESTS;
}

describe('resolveDatabasePath under NOT-801 isolation', () => {
  it('rejects an outer-HOME DB override before any I/O', () => {
    const outer = makeOuterHome();
    useOuterHome(outer.root);
    setDbPath(outer.canaryDb);
    expect(() => resolveDatabasePath()).toThrow(/outer operator HOME/);
    expect(fs.readFileSync(outer.canaryDb, 'utf8')).toBe(outer.bytes);
  });

  it('rejects a symlink escaping into the outer HOME', () => {
    const outer = makeOuterHome();
    useOuterHome(outer.root);
    const linkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-d1-link-'));
    tmpRoots.push(linkDir);
    const link = path.join(linkDir, 'agent_deck.db');
    fs.symlinkSync(outer.canaryDb, link);
    setDbPath(link);
    // Lexically a tmpdir path — but it resolves into the operator HOME.
    expect(() => resolveDatabasePath()).toThrow(/outer operator HOME/);
    expect(fs.readFileSync(outer.canaryDb, 'utf8')).toBe(outer.bytes);
  });

  it('rejects a missing outer-HOME DB path without creating it', () => {
    const outer = makeOuterHome();
    useOuterHome(outer.root);
    const missing = path.join(outer.root, 'missing.db');
    setDbPath(missing);
    expect(() => resolveDatabasePath()).toThrow(/outer operator HOME/);
    expect(fs.existsSync(missing)).toBe(false);
  });

  it('rejects a DB override outside the tmpdir before any I/O', () => {
    saveEnv('AGENT_DECK_DB_PATH', 'AGENT_DECK_USE_CWD_DB', 'AGENT_DECK_ALLOW_REAL_HOME_IN_TESTS');
    const outside = path.join(path.sep, 'agent-deck-canary-outside-tmpdir.db');
    setDbPath(outside);
    expect(() => resolveDatabasePath()).toThrow(/outside test-owned storage/);
    expect(fs.existsSync(outside)).toBe(false);
  });

  it('rejects AGENT_DECK_USE_CWD_DB without the explicit bypass', () => {
    saveEnv('AGENT_DECK_DB_PATH', 'AGENT_DECK_USE_CWD_DB', 'AGENT_DECK_ALLOW_REAL_HOME_IN_TESTS');
    delete process.env.AGENT_DECK_DB_PATH;
    delete process.env.AGENT_DECK_ALLOW_REAL_HOME_IN_TESTS;
    process.env.AGENT_DECK_USE_CWD_DB = '1';
    // The checkout is not test-owned storage: this used to resolve (and on
    // open, create) agent_deck.db in the repo. Which message fires depends
    // on the checkout's own location (under the outer HOME or not).
    expect(() => resolveDatabasePath()).toThrow(/outer operator HOME|outside test-owned storage/);
    expect(fs.existsSync(path.join(process.cwd(), 'agent_deck.db'))).toBe(false);
  });

  it('still honors an explicit tmpdir DB override', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-d1-ok-'));
    tmpRoots.push(dir);
    const custom = path.join(dir, 'custom.db');
    setDbPath(custom);
    expect(resolveDatabasePath()).toBe(custom);
  });

  it('keeps the explicit bypass for default-resolution assertions', () => {
    const outer = makeOuterHome();
    useOuterHome(outer.root);
    saveEnv('AGENT_DECK_DB_PATH', 'AGENT_DECK_ALLOW_REAL_HOME_IN_TESTS');
    process.env.AGENT_DECK_DB_PATH = outer.canaryDb;
    process.env.AGENT_DECK_ALLOW_REAL_HOME_IN_TESTS = '1';
    expect(resolveDatabasePath()).toBe(outer.canaryDb);
  });
});

describe('resolveDashboardOrigin under NOT-801 isolation', () => {
  it('rejects an outer-HOME UI dist before the existsSync', () => {
    const outer = makeOuterHome();
    useOuterHome(outer.root);
    saveEnv('AGENT_DECK_UI_DIST', 'AGENT_DECK_DASHBOARD_URL', 'AGENT_DECK_ALLOW_REAL_HOME_IN_TESTS');
    delete process.env.AGENT_DECK_DASHBOARD_URL;
    delete process.env.AGENT_DECK_ALLOW_REAL_HOME_IN_TESTS;
    process.env.AGENT_DECK_UI_DIST = outer.root;
    expect(() => resolveDashboardOrigin()).toThrow(/outer operator HOME/);
    expect(fs.readFileSync(outer.canaryDb, 'utf8')).toBe(outer.bytes);
  });

  it('ignores a missing tmpdir UI dist without throwing', () => {
    saveEnv('AGENT_DECK_UI_DIST', 'AGENT_DECK_DASHBOARD_URL', 'AGENT_DECK_ALLOW_REAL_HOME_IN_TESTS');
    delete process.env.AGENT_DECK_DASHBOARD_URL;
    delete process.env.AGENT_DECK_ALLOW_REAL_HOME_IN_TESTS;
    process.env.AGENT_DECK_UI_DIST = path.join(os.tmpdir(), 'agent-deck-missing-ui-dist');
    expect(resolveDashboardOrigin()).toBe('http://localhost:3000');
  });
});
