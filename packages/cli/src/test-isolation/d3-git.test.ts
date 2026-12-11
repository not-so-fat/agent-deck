/**
 * NOT-801 D3 acceptance: Deck scratch fixtures never discover a parent Git
 * repository.
 *
 * The non-repository Muse fixture (`use --client muse` without `git init`)
 * runs with its scratch nested under a disposable Git repository holding a
 * marker in `info/exclude`: the not-inside-a-repo warning still appears
 * (filesystem walk and subprocess git both bounded by the fixture ceiling,
 * inherited `GIT_DIR`/`GIT_WORK_TREE`/`GIT_INDEX_FILE` cleared/sanitized)
 * and the marker file is byte-identical. Intentional repo fixtures keep
 * working, pinned both by the in-file own-repo case and the untouched
 * git-init suites (`use`, host connections, codex) run as regression.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { gitCeilingForWorkspace } from '@agent-deck/shared';

import { isInsideGitRepository } from '../host-connection';
import { parseUseArgs, runUse } from '../use';

const createCollectionAdminMock = vi.fn();

vi.mock('../backend-runtime', () => ({
  createCollectionAdmin: () => createCollectionAdminMock(),
}));

function defaultCollectionAdmin() {
  return {
    resolveDeck: async (ref: string) =>
      ref === 'dev' ? { id: 'deck-1', name: 'dev' } : null,
    listDeckPlaybookStubs: async () => [],
  };
}

const tmpRoots: string[] = [];
const savedEnv = new Map<string, string | undefined>();

afterEach(() => {
  vi.restoreAllMocks();
  createCollectionAdminMock.mockReset();
  for (const [name, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  savedEnv.clear();
  for (const root of tmpRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function saveEnv(name: string): void {
  if (!savedEnv.has(name)) {
    savedEnv.set(name, process.env[name]);
  }
}

function track(root: string): string {
  tmpRoots.push(root);
  return root;
}

const MARKER_BYTES = '# d3-marker: disposable parent repo — must stay byte-identical\n';

/** Disposable parent repo with a marker in `info/exclude`, plus a scratch dir under it. */
function makeNestedScratch(): { repo: string; scratch: string; markerPath: string } {
  const repo = track(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-d3-repo-')));
  execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
  const markerPath = path.join(repo, '.git', 'info', 'exclude');
  fs.writeFileSync(markerPath, MARKER_BYTES, 'utf8');
  const scratch = path.join(repo, 'scratch');
  fs.mkdirSync(scratch, { recursive: true });
  return { repo, scratch, markerPath };
}

function useFakeHome(): void {
  const fakeHome = track(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-d3-home-')));
  const fakeXdg = track(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-d3-xdg-')));
  vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
  saveEnv('XDG_CONFIG_HOME');
  process.env.XDG_CONFIG_HOME = fakeXdg;
}

function setCeiling(workspace: string): void {
  saveEnv('GIT_CEILING_DIRECTORIES');
  process.env.GIT_CEILING_DIRECTORIES = gitCeilingForWorkspace(workspace);
}

function clearCeiling(): void {
  saveEnv('GIT_CEILING_DIRECTORIES');
  delete process.env.GIT_CEILING_DIRECTORIES;
}

async function runMuseUse(workspaceRoot: string): Promise<string> {
  createCollectionAdminMock.mockImplementation(defaultCollectionAdmin);
  const parsed = parseUseArgs(['dev', '--client', 'muse']);
  expect('error' in parsed).toBe(false);
  if ('error' in parsed) {
    return '';
  }
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const result = await runUse({ ...parsed, workspaceRoot });
  expect('error' in result).toBe(false);
  expect(fs.existsSync(path.join(workspaceRoot, '.agent-deck', 'use.json'))).toBe(true);
  expect(fs.existsSync(path.join(workspaceRoot, '.mcp.json'))).toBe(true);
  return warn.mock.calls.flat().join('\n');
}

describe('D3 no parent-Git discovery', () => {
  it('warns for scratch nested under a repo; the info/exclude marker is byte-identical', async () => {
    const { scratch, markerPath } = makeNestedScratch();
    useFakeHome();
    setCeiling(scratch);

    const warned = await runMuseUse(scratch);
    expect(warned).toContain('not inside a git repository');
    expect(warned).toContain('.mcp.json only inside a repository');
    expect(fs.readFileSync(markerPath, 'utf8')).toBe(MARKER_BYTES);
    // The host-connection walk agrees with the use walk.
    expect(isInsideGitRepository(scratch)).toBe(false);
  });

  it('stays bounded with hostile GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE set', async () => {
    const { repo, scratch, markerPath } = makeNestedScratch();
    useFakeHome();
    setCeiling(scratch);
    for (const [name, value] of [
      ['GIT_DIR', path.join(repo, '.git')],
      ['GIT_WORK_TREE', repo],
      ['GIT_INDEX_FILE', path.join(repo, '.git', 'index')],
    ] as const) {
      saveEnv(name);
      process.env[name] = value;
    }

    const warned = await runMuseUse(scratch);
    // Without the child sanitize, GIT_DIR alone would aim the exclude
    // write at the parent marker; without the ceiling, the walk would
    // find the parent repo and stay silent.
    expect(warned).toContain('not inside a git repository');
    expect(fs.readFileSync(markerPath, 'utf8')).toBe(MARKER_BYTES);
    expect(isInsideGitRepository(scratch)).toBe(false);
  });

  it('control: without a ceiling the parent repo is discovered (production behavior)', async () => {
    const { scratch, markerPath } = makeNestedScratch();
    useFakeHome();
    clearCeiling();

    const warned = await runMuseUse(scratch);
    expect(warned).not.toContain('not inside a git repository');
    expect(isInsideGitRepository(scratch)).toBe(true);
    // … and the discovered repo's exclude file takes the patterns, which
    // is exactly the write the ceiling prevents above.
    expect(fs.readFileSync(markerPath, 'utf8')).toContain('/.agent-deck/');
  });

  it('creates no Git metadata outside an explicitly initialized fixture workspace', async () => {
    const tempRoot = track(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-d3-clean-')));
    const parent = path.join(tempRoot, 'parent');
    const workspace = path.join(parent, 'workspace');
    fs.mkdirSync(workspace, { recursive: true });
    useFakeHome();
    vi.spyOn(os, 'tmpdir').mockReturnValue(tempRoot);
    setCeiling(workspace);

    const tempGit = path.join(tempRoot, '.git');
    const parentGit = path.join(parent, '.git');
    const workspaceGit = path.join(workspace, '.git');
    expect(fs.existsSync(tempGit)).toBe(false);
    expect(fs.existsSync(parentGit)).toBe(false);

    const warned = await runMuseUse(workspace);
    expect(warned).toContain('not inside a git repository');
    expect(fs.existsSync(workspaceGit)).toBe(false);
    expect(fs.existsSync(parentGit)).toBe(false);
    expect(fs.existsSync(tempGit)).toBe(false);

    execFileSync('git', ['init'], { cwd: workspace, stdio: 'ignore' });
    expect(fs.statSync(workspaceGit).isDirectory()).toBe(true);
    expect(fs.existsSync(parentGit)).toBe(false);
    expect(fs.existsSync(tempGit)).toBe(false);
  });

  it('an intentional repo at the scratch dir still works with a ceiling', async () => {
    const workspace = track(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-d3-own-')));
    execFileSync('git', ['init'], { cwd: workspace, stdio: 'ignore' });
    useFakeHome();
    setCeiling(workspace);

    const warned = await runMuseUse(workspace);
    expect(warned).not.toContain('not inside a git repository');
    expect(isInsideGitRepository(workspace)).toBe(true);
    const exclude = fs.readFileSync(path.join(workspace, '.git', 'info', 'exclude'), 'utf8');
    expect(exclude).toContain('/.agent-deck/');
  });
});
