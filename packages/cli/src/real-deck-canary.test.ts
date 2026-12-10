import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  assertRealDeckSurvived,
  deadAmong,
  isAlive,
  readRealDeckPids,
} from '../../../scripts/vitest/real-deck-canary.mjs';

/** A pid that certainly exited: spawn something trivial and reuse its pid. */
function deadPid(): number {
  const done = spawnSync(process.execPath, ['-e', '0']);
  return done.pid as number;
}

describe('real-deck canary', () => {
  it('treats this process as alive and an exited child as dead', () => {
    expect(isAlive(process.pid)).toBe(true);
    expect(isAlive(deadPid())).toBe(false);
  });

  it('passes silently when every recorded pid is still alive', () => {
    expect(() => assertRealDeckSurvived([['supervisor', process.pid]])).not.toThrow();
  });

  it('names what died, so the failure points at the cause', () => {
    const gone = deadPid();
    expect(() => assertRealDeckSurvived([['backend', gone]])).toThrow(
      new RegExp(`killed a watched Agent Deck process: backend \\(pid ${gone}\\)`),
    );
  });

  it('reports every dead pid, not just the first', () => {
    expect(deadAmong([['backend', deadPid()], ['mcp', deadPid()], ['supervisor', process.pid]])).toHaveLength(2);
  });

  it('protects nothing when no deck is running', () => {
    expect(readRealDeckPids('/nonexistent-agent-deck-home')).toEqual([]);
    expect(() => assertRealDeckSurvived([])).not.toThrow();
  });
});

describe('canary default store (NOT-801 D2)', () => {
  const saved: Record<string, string | undefined> = {};
  const tmpRoots: string[] = [];

  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
      delete saved[name];
    }
    for (const root of tmpRoots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  function saveEnv(name: string): void {
    if (!(name in saved)) {
      saved[name] = process.env[name];
    }
  }

  it('watches a fake store under the suite root, never the operator HOME', () => {
    saveEnv('AGENT_DECK_HOME');
    saveEnv('AGENT_DECK_CANARY_HOME');
    saveEnv('HOME');
    const suite = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-canary-suite-'));
    const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-canary-outer-'));
    tmpRoots.push(suite, outer);
    // A live-looking operator store the canary must not read.
    fs.mkdirSync(path.join(outer, '.agent-deck'), { recursive: true });
    fs.writeFileSync(
      path.join(outer, '.agent-deck', 'run.json'),
      JSON.stringify({ cliPid: deadPid(), backendPid: deadPid(), mcpPid: deadPid() }),
      'utf8',
    );
    process.env.HOME = outer;
    process.env.AGENT_DECK_HOME = suite;
    delete process.env.AGENT_DECK_CANARY_HOME;

    // Default: the fake suite store is empty, so nothing is watched — the
    // operator run.json above is not read.
    expect(readRealDeckPids()).toEqual([]);

    // The default watch location is the fake store: synthetic pids written
    // there are watched, and a dead one fails the run.
    const fakeHome = path.join(suite, 'canary-home');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, 'run.json'),
      JSON.stringify({ cliPid: process.pid, backendPid: deadPid(), mcpPid: process.pid }),
      'utf8',
    );
    const recorded = readRealDeckPids();
    expect(recorded).toHaveLength(3);
    expect(() => assertRealDeckSurvived(recorded)).toThrow(/killed a watched Agent Deck process/);
  });

  it('honors AGENT_DECK_CANARY_HOME for the self-test override only', () => {
    saveEnv('AGENT_DECK_CANARY_HOME');
    const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-canary-override-'));
    tmpRoots.push(fake);
    fs.writeFileSync(
      path.join(fake, 'run.json'),
      JSON.stringify({ cliPid: process.pid, backendPid: process.pid, mcpPid: process.pid }),
      'utf8',
    );
    process.env.AGENT_DECK_CANARY_HOME = fake;
    const recorded = readRealDeckPids();
    expect(recorded).toHaveLength(3);
    expect(() => assertRealDeckSurvived(recorded)).not.toThrow();
  });
});
