/**
 * NOT-801 D3: subprocess git probes stay bounded for no-repo fixtures and
 * keep working for intentional repos. `defaultIsGitRepo` clears inherited
 * discovery overrides (`GIT_DIR` would otherwise win over `-C`) while a
 * test ceiling passes through to the child.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { gitCeilingForWorkspace } from '@agent-deck/shared';

import { defaultIsGitRepo } from './codex';

describe('defaultIsGitRepo under NOT-801 D3', () => {
  const saved = new Map<string, string | undefined>();
  const tmpRoots: string[] = [];

  function saveEnv(name: string): void {
    if (!saved.has(name)) {
      saved.set(name, process.env[name]);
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

  function makeRepo(): { root: string; sub: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-d3be-'));
    tmpRoots.push(root);
    execFileSync('git', ['init'], { cwd: root, stdio: 'ignore' });
    const sub = path.join(root, 'sub');
    fs.mkdirSync(sub, { recursive: true });
    return { root, sub };
  }

  function setCeiling(workspace: string): void {
    saveEnv('GIT_CEILING_DIRECTORIES');
    process.env.GIT_CEILING_DIRECTORIES = gitCeilingForWorkspace(workspace);
  }

  it('finds a subdir of a repo without a ceiling (production behavior)', () => {
    const { sub } = makeRepo();
    saveEnv('GIT_CEILING_DIRECTORIES');
    delete process.env.GIT_CEILING_DIRECTORIES;
    expect(defaultIsGitRepo(sub)).toBe(true);
  });

  it('stays bounded under a ceiling even with hostile discovery overrides', () => {
    const { root, sub } = makeRepo();
    setCeiling(sub);
    for (const [name, value] of [
      ['GIT_DIR', path.join(root, '.git')],
      ['GIT_WORK_TREE', root],
      ['GIT_INDEX_FILE', path.join(root, '.git', 'index')],
    ] as const) {
      saveEnv(name);
      process.env[name] = value;
    }
    // Without the sanitize, GIT_DIR alone would answer true for any cwd.
    expect(defaultIsGitRepo(sub)).toBe(false);
  });

  it('still finds an intentional repo at the workspace with a ceiling', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-d3own-'));
    tmpRoots.push(dir);
    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    setCeiling(dir);
    expect(defaultIsGitRepo(dir)).toBe(true);
  });
});
