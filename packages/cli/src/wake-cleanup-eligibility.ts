/**
 * `agent-deck wake-cleanup-eligibility` (NOT-768): ask the local daemon which
 * run ids have no pending or in-flight terminal wake dispatch (safe for
 * agent-box wake-claim cleanup).
 */
import { AgentRunWakeCleanupEligibilityResponseSchema } from '@agent-deck/shared';

import { readAdminSecret } from './admin-secret';
import { readCliBackendPort } from './defaults';

const REQUEST_TIMEOUT_MS = 10_000;

export type WakeCleanupEligibilityArgs = { kind: 'check'; runIds: string[] } | { kind: 'help' };

export function parseWakeCleanupEligibilityArgs(args: string[]): WakeCleanupEligibilityArgs | { error: string } {
  let runIds: string[] | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      return { kind: 'help' };
    }
    if (arg === '--runs') {
      const raw = args[++i];
      if (!raw?.trim()) {
        return { error: '--runs needs a comma-separated list of run ids' };
      }
      runIds = raw
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean);
      if (runIds.length === 0) {
        return { error: '--runs needs at least one run id' };
      }
    } else {
      return { error: `Unknown option: ${arg}` };
    }
  }
  if (!runIds) {
    return { error: 'Missing --runs <runId,runId,...>' };
  }
  return { kind: 'check', runIds };
}

export function printWakeCleanupEligibilityUsage(write: (line: string) => void = console.log): void {
  write(`Usage:
  agent-deck wake-cleanup-eligibility --runs <runId,runId,...>
    Ask the daemon which run ids are safe for agent-box wake-claim cleanup (JSON on stdout).`);
}

export function wakeCleanupBackendUrl(): string {
  return `http://127.0.0.1:${readCliBackendPort()}`;
}

export type WakeCleanupEligibilityDeps = {
  backendUrl?: string;
  fetch?: typeof fetch;
  readSecret?: () => Promise<string | null>;
  log?: (line: string) => void;
  error?: (line: string) => void;
};

export async function runWakeCleanupEligibility(
  args: string[],
  deps: WakeCleanupEligibilityDeps = {},
): Promise<number> {
  const log = deps.log ?? console.log;
  const err = deps.error ?? console.error;
  const parsed = parseWakeCleanupEligibilityArgs(args);
  if ('error' in parsed) {
    err(`[agent-deck] ${parsed.error}`);
    printWakeCleanupEligibilityUsage(err);
    return 1;
  }
  if (parsed.kind === 'help') {
    printWakeCleanupEligibilityUsage(log);
    return 0;
  }
  const secret = await (deps.readSecret ?? readAdminSecret)();
  if (!secret) {
    err('[agent-deck] No admin secret on this host (~/.agent-deck/admin-secret); start Agent Deck first.');
    return 1;
  }
  const base = (deps.backendUrl ?? wakeCleanupBackendUrl()).replace(/\/$/, '');
  const doFetch = deps.fetch ?? fetch;
  let response: Response;
  try {
    response = await doFetch(`${base}/api/agent-run-wake-cleanup-eligibility`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${secret}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ runIds: parsed.runIds }),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    err(`[agent-deck] Wake cleanup eligibility request failed: ${String(error)}`);
    return 1;
  }
  if (!response.ok) {
    err(`[agent-deck] Wake cleanup eligibility refused (${response.status})`);
    return 1;
  }
  let json: unknown;
  try {
    json = await response.json();
  } catch {
    err('[agent-deck] Wake cleanup eligibility response was not JSON');
    return 1;
  }
  const envelope = json as { success?: boolean; data?: unknown };
  const data = AgentRunWakeCleanupEligibilityResponseSchema.safeParse(envelope.data);
  if (!envelope.success || !data.success) {
    err('[agent-deck] Wake cleanup eligibility response was malformed');
    return 1;
  }
  log(JSON.stringify(data.data, null, 2));
  return 0;
}