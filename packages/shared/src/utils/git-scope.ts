import path from 'node:path';

/**
 * Discovery overrides that would redirect a `git -C <dir>` probe away from
 * `<dir>` (`GIT_DIR` wins over `-C`, and friends redirect the work tree,
 * index and common dir). Cleared for every git probe child so lookup means
 * "starting at this dir" no matter what the parent exported. `GIT_CONFIG_*`
 * overrides are cleared by the test harness (`scripts/vitest/test-env.mjs`)
 * instead: unlike these, they do not redirect discovery.
 */
export const GIT_DISCOVERY_ENV_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
] as const;

/**
 * Ceiling dirs from `GIT_CEILING_DIRECTORIES` (git's own `path.delimiter`
 * separated format), resolved. Empty when unset.
 */
export function gitCeilingDirectories(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.GIT_CEILING_DIRECTORIES;
  if (!raw?.trim()) {
    return [];
  }
  return raw
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => path.resolve(entry));
}

/**
 * The ceiling that bounds repository lookup to `workspace` itself
 * (NOT-801 D3): git refuses to chdir *into* a ceiling dir, so the ceiling
 * must be the workspace's *parent* — naming the workspace itself does not
 * bound anything (verified against git: `ceiling=<ws>`, `cwd=<ws>/sub`
 * still discovers `<ws>`'s parent repo). A repo at the workspace itself is
 * still found: discovery checks the starting dir before ascending.
 */
export function gitCeilingForWorkspace(workspace: string): string {
  return path.dirname(path.resolve(workspace));
}

/**
 * True when an ancestor walk currently at `current` must not ascend
 * further: the next step would enter a ceiling dir (git's own rule), or
 * `current` is already the filesystem root. With no ceilings this is
 * exactly the historical "stop at root" behavior.
 */
export function gitLookupHitsCeiling(
  current: string,
  ceilings: readonly string[] = gitCeilingDirectories(),
): boolean {
  const resolved = path.resolve(current);
  const parent = path.dirname(resolved);
  if (parent === resolved) {
    return true;
  }
  return ceilings.includes(parent);
}

/**
 * Env for a `git -C <dir>` probe child: discovery overrides cleared, the
 * ceiling passed through so no-repo fixtures stay bounded inside the
 * child too. Always a fresh object.
 */
export function gitChildEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }
  for (const name of GIT_DISCOVERY_ENV_VARS) {
    delete env[name];
  }
  return env;
}
