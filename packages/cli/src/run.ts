/**
 * `agent-deck run` (NOT-1313): local worker execution is retired.
 *
 * Deck no longer spawns Claude/Codex/Cursor/Muse workers or forwards runs
 * to a Runner; fleet execution lives on Runner nodes (NOT-1312) and Deck
 * serves scoped grants, skills, and feedback only. Launching a run from
 * this CLI — foreground, `--detach`, or `--resume` — therefore prints a
 * retired message and exits non-zero without constructing a run service,
 * creating client adapters, or running any prelaunch isolation checks.
 *
 * The read-only poll subcommands (`status`, `log`, `list`) remain so
 * pre-retirement run records under `~/.agent-deck/runs/<runId>/` stay
 * inspectable by an operator. See docs/DELEGATION.md ("Legacy run
 * records and rollback").
 */
export const RUN_LAUNCH_RETIRED_MESSAGE =
  'agent-deck run launch was retired (NOT-1313): Deck serves grants, skills, and feedback only; ' +
  'fleet execution runs on Runner nodes. Legacy run records remain readable via `agent-deck run status|log|list`.';

export type RunCommandDeps = {
  homeDir?: string;
  followPollMs?: number;
};

export function printRunHelp(): void {
  console.log(`Usage:
  agent-deck run status <runId> [--json]
  agent-deck run log <runId> [--tail <n>] [--follow] [--json]
  agent-deck run list [--json] [--limit <n>]

${RUN_LAUNCH_RETIRED_MESSAGE}

Poll a legacy run without parsing files by hand:

  status <runId>         State (running|ended|error|died), sessionId, log path.
  log <runId>            One readable line per event; --json prints raw JSONL.
  list                   Recent runs, newest first (default limit 20).`);
}

export async function runRunCommand(
  args: string[],
  deps: RunCommandDeps = {},
): Promise<number> {
  // Poll subcommands (NOT-402) share the `run` prefix with the retired
  // launch (NOT-400) and stay read-only over legacy run records.
  const [head, ...tail] = args;
  if (head === 'status' || head === 'log' || head === 'list') {
    const inspect = await import('./run-status');
    if (head === 'status') {
      return inspect.runRunStatusCommand(tail, { homeDir: deps.homeDir });
    }
    if (head === 'log') {
      return inspect.runRunLogCommand(tail, {
        homeDir: deps.homeDir,
        ...(deps.followPollMs !== undefined ? { followPollMs: deps.followPollMs } : {}),
      });
    }
    return inspect.runRunListCommand(tail, { homeDir: deps.homeDir });
  }
  if (head === '--help' || head === '-h') {
    printRunHelp();
    return 0;
  }
  console.error(RUN_LAUNCH_RETIRED_MESSAGE);
  return 1;
}
