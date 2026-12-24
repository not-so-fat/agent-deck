import { approvedWorkerDeckIds, resolveAgentDeckHome, writeWorkerDeckApprovals } from '@agent-deck/shared';
import { createCollectionAdmin, type CliCollectionAdmin } from './backend-runtime';

/**
 * Manage the worker decks that the launcher may request for each calling deck.
 */
export interface WorkerDecksOptions {
  /** Calling deck (name or id). */
  callerRef: string;
  /** Worker decks to approve (replaces the list); absent means show. */
  workerRefs: string[];
  clear: boolean;
  /** Print the resulting decks (caller first) as a JSON array of {id, name}. */
  json?: boolean;
}

export type WorkerDecksDeps = {
  resolveDeck(ref: string): Promise<{ id: string; name: string } | null>;
  homeDir?: string;
};

function defaultDeps(): WorkerDecksDeps {
  const admin: CliCollectionAdmin = createCollectionAdmin();
  return { resolveDeck: (ref) => admin.resolveDeck(ref) };
}

export function parseWorkerDecksArgs(args: string[]): WorkerDecksOptions | { error: string } {
  const refs: string[] = [];
  let clear = false;
  let json = false;
  for (const arg of args) {
    if (arg === '--clear') {
      clear = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--help' || arg === '-h') {
      return { error: 'help' };
    } else if (arg.startsWith('-')) {
      return { error: `Unknown worker-decks option: ${arg}` };
    } else {
      refs.push(arg);
    }
  }
  const [callerRef, ...workerRefs] = refs;
  if (!callerRef) {
    return { error: 'Name the calling deck: agent-deck worker-decks <deck> [<worker-deck>...]' };
  }
  if (clear && workerRefs.length > 0) {
    return { error: 'Pass either worker decks or --clear, not both' };
  }
  return { callerRef, workerRefs, clear, json };
}

export type WorkerDecksResult = {
  action: 'show' | 'set' | 'clear';
  caller: { id: string; name: string };
  /** Approved worker decks after the action; a deleted deck shows its id as name. */
  workers: Array<{ id: string; name: string }>;
};

export async function runWorkerDecks(
  parsed: WorkerDecksOptions,
  deps: WorkerDecksDeps = defaultDeps(),
): Promise<WorkerDecksResult | { error: string }> {
  const homeDir = deps.homeDir ?? resolveAgentDeckHome();
  const caller = await deps.resolveDeck(parsed.callerRef);
  if (!caller) {
    return { error: `Deck not found: ${parsed.callerRef}` };
  }
  let action: WorkerDecksResult['action'] = 'show';
  if (parsed.clear) {
    writeWorkerDeckApprovals(homeDir, caller.id, []);
    action = 'clear';
  } else if (parsed.workerRefs.length > 0) {
    const ids: string[] = [];
    for (const ref of parsed.workerRefs) {
      const worker = await deps.resolveDeck(ref);
      if (!worker) {
        return { error: `Deck not found: ${ref}` };
      }
      if (worker.id === caller.id) {
        return { error: `A deck cannot be its own worker deck: ${worker.name}` };
      }
      ids.push(worker.id);
    }
    writeWorkerDeckApprovals(homeDir, caller.id, ids);
    action = 'set';
  }
  const workers = await Promise.all(
    approvedWorkerDeckIds(homeDir, caller.id).map(async (id) => (await deps.resolveDeck(id)) ?? { id, name: id }),
  );
  return { action, caller, workers };
}

export function formatWorkerDecksResult(result: WorkerDecksResult): string {
  if (result.workers.length === 0) {
    return result.action === 'clear'
      ? `Worker decks cleared for ${result.caller.name}.`
      : `No worker decks approved for ${result.caller.name}.`;
  }
  const names = result.workers.map((deck) => deck.name).join(', ');
  return result.action === 'set'
    ? `Worker decks for ${result.caller.name} set to: ${names}`
    : `Worker decks for ${result.caller.name}: ${names}`;
}

/**
 * NOT-1411: the machine-readable deck list — the calling deck itself first,
 * then each approved worker deck, as `[{id, name}]` with UUID ids. One
 * answer serves name→UUID lookup, approval checks, and grant deck lists.
 */
export function formatWorkerDecksJson(result: WorkerDecksResult): string {
  const decks = [result.caller];
  for (const worker of result.workers) {
    if (!decks.some((deck) => deck.id === worker.id)) {
      decks.push(worker);
    }
  }
  return JSON.stringify(
    decks.map((deck) => ({ id: deck.id, name: deck.name })),
    null,
    2,
  );
}

export async function runWorkerDecksCommand(
  args: string[],
  deps: WorkerDecksDeps = defaultDeps(),
): Promise<number> {
  const parsed = parseWorkerDecksArgs(args);
  if ('error' in parsed) {
    if (parsed.error === 'help') {
      console.log(`Usage:
  agent-deck worker-decks <deck> [--json]             Show the worker decks approved for <deck>
  agent-deck worker-decks <deck> <worker-deck>...     Approve exactly these worker decks for <deck>
  agent-deck worker-decks <deck> --clear              Remove every worker deck approval for <deck>

With --json the decks print as a JSON array of {id, name} objects: the deck
itself first, then each approved worker deck.
The launcher checks these approvals when submitting work. Each list applies
only to the calling deck.`);
      return 0;
    }
    console.error(parsed.error);
    return 1;
  }
  const result = await runWorkerDecks(parsed, deps);
  if ('error' in result) {
    console.error(result.error);
    return 1;
  }
  console.log(parsed.json ? formatWorkerDecksJson(result) : formatWorkerDecksResult(result));
  return 0;
}
