import fs from 'node:fs';
import path from 'node:path';

// Legacy grant ownership checks still consult the recorded submitting session.
const RUN_META_STATES = ['running', 'ended', 'error', 'canceled', 'died'] as const;
type RunMeta = {
  runId: string;
  deck: string;
  client: string;
  startedAt: string;
  state: (typeof RUN_META_STATES)[number];
  startedBySessionId?: string;
};

export function runsRoot(homeDir: string): string {
  return path.join(homeDir, 'runs');
}

/** Default record location for `runId` under `homeDir`. */
export function runPaths(
  homeDir: string,
  runId: string,
): { dir: string; metaPath: string; logPath: string } {
  const dir = path.join(runsRoot(homeDir), runId);
  return { dir, metaPath: path.join(dir, 'meta.json'), logPath: path.join(dir, 'run.jsonl') };
}

export type MetaRead =
  | { ok: true; meta: RunMeta }
  | { ok: false; reason: string; partial: Partial<RunMeta> };

export function readRunMeta(metaPath: string): MetaRead {
  let raw: string;
  try {
    raw = fs.readFileSync(metaPath, 'utf8');
  } catch {
    return { ok: false, reason: 'unreadable', partial: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'invalid JSON', partial: {} };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, reason: 'not an object', partial: {} };
  }
  const partial = parsed as Partial<RunMeta>;
  if (
    typeof partial.runId !== 'string' ||
    typeof partial.deck !== 'string' ||
    typeof partial.client !== 'string' ||
    typeof partial.startedAt !== 'string' ||
    !(RUN_META_STATES as readonly unknown[]).includes(partial.state)
  ) {
    return { ok: false, reason: 'missing required fields', partial };
  }
  return { ok: true, meta: partial as RunMeta };
}
