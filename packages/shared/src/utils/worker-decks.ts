import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

/**
 * NOT-879: owner-approved worker decks per calling deck. A session on a
 * calling deck (for example `leader`) may pass `start_run({ deck })` naming
 * one of these decks (for example `planner`) and the worker runs there,
 * while the calling session stays on its own deck. Lives at
 * `$AGENT_DECK_HOME/worker-decks.json`; deck ids are authoritative, so a
 * rename keeps the approval and `start_run` matches the live deck name.
 *
 * Owner-only: written by `agent-deck worker-decks`, never by an MCP tool.
 * An approval belongs to exactly one calling deck; another deck's list
 * grants nothing.
 */
export const WORKER_DECKS_FILENAME = 'worker-decks.json';
export const WORKER_DECKS_FILE_VERSION = 1;

export const WorkerDecksFileSchema = z.object({
  version: z.literal(WORKER_DECKS_FILE_VERSION),
  /** Calling deck id → approved worker deck ids. */
  approvals: z.record(z.string().min(1), z.array(z.string().min(1))),
  updatedAt: z.string().min(1),
});

export type WorkerDecksFile = z.infer<typeof WorkerDecksFileSchema>;

export function resolveWorkerDecksPath(homeDir: string): string {
  return path.join(homeDir, WORKER_DECKS_FILENAME);
}

/**
 * All approvals, keyed by calling deck id. A missing, unreadable, corrupt,
 * or wrong-shaped file means "nothing approved" — fail closed, never throw.
 */
export function readWorkerDeckApprovals(homeDir: string): Record<string, string[]> {
  try {
    const parsed = WorkerDecksFileSchema.safeParse(
      JSON.parse(fs.readFileSync(resolveWorkerDecksPath(homeDir), 'utf8')),
    );
    return parsed.success ? parsed.data.approvals : {};
  } catch {
    return {};
  }
}

/** Approved worker deck ids for one calling deck (empty when none). */
export function approvedWorkerDeckIds(homeDir: string, callerDeckId: string): string[] {
  const approvals = readWorkerDeckApprovals(homeDir);
  return Object.prototype.hasOwnProperty.call(approvals, callerDeckId) ? approvals[callerDeckId] : [];
}

/**
 * Replace the approved worker decks for one calling deck. An empty list
 * removes the calling deck's entry. Returns the path written.
 */
export function writeWorkerDeckApprovals(homeDir: string, callerDeckId: string, workerDeckIds: string[]): string {
  const approvals = { ...readWorkerDeckApprovals(homeDir) };
  const unique = [...new Set(workerDeckIds.filter((id) => id && id !== callerDeckId))];
  if (unique.length > 0) {
    approvals[callerDeckId] = unique;
  } else {
    delete approvals[callerDeckId];
  }
  const record: WorkerDecksFile = {
    version: WORKER_DECKS_FILE_VERSION,
    approvals,
    updatedAt: new Date().toISOString(),
  };
  const target = resolveWorkerDecksPath(homeDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, target);
  return target;
}
