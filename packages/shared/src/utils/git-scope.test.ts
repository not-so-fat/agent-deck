import { afterEach, describe, expect, it } from 'vitest';
import path from 'node:path';

import {
  gitCeilingDirectories,
  gitCeilingForWorkspace,
  gitChildEnv,
  gitLookupHitsCeiling,
} from './git-scope';

describe('git scope helpers (NOT-801 D3)', () => {
  const saved = new Map<string, string | undefined>();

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
  });

  it('parses GIT_CEILING_DIRECTORIES in git format, resolved', () => {
    saveEnv('GIT_CEILING_DIRECTORIES');
    process.env.GIT_CEILING_DIRECTORIES = `/a/b${path.delimiter}  ${path.delimiter}rel`;
    expect(gitCeilingDirectories()).toEqual([path.resolve('/a/b'), path.resolve('rel')]);
    delete process.env.GIT_CEILING_DIRECTORIES;
    expect(gitCeilingDirectories()).toEqual([]);
  });

  it('bounds a workspace with its parent dir, not itself', () => {
    // Git refuses to chdir *into* a ceiling dir: naming the workspace
    // itself would not bound anything.
    expect(gitCeilingForWorkspace('/a/b/ws')).toBe(path.resolve('/a/b'));
  });

  it('stops an ancestor walk before entering a ceiling', () => {
    const ceilings = [path.resolve('/a/b')];
    expect(gitLookupHitsCeiling('/a/b/ws', ceilings)).toBe(true);
    expect(gitLookupHitsCeiling('/a/b/ws/sub', [])).toBe(false);
    expect(gitLookupHitsCeiling(path.resolve('/'), ceilings)).toBe(true);
    // Without ceilings only the filesystem root stops the walk.
    expect(gitLookupHitsCeiling('/a/b/ws', [])).toBe(false);
  });

  it('clears discovery overrides for git children but keeps the ceiling', () => {
    const env = gitChildEnv({
      PATH: '/usr/bin',
      GIT_CEILING_DIRECTORIES: '/a/b',
      GIT_DIR: '/repo/.git',
      GIT_WORK_TREE: '/repo',
      GIT_INDEX_FILE: '/repo/.git/index',
      GIT_COMMON_DIR: '/repo/.git',
    });
    expect(env).toEqual({ PATH: '/usr/bin', GIT_CEILING_DIRECTORIES: '/a/b' });
  });
});
