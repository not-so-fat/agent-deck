import {
  createCredentialManager,
  parseConnections,
  readSecretFromStdin,
  runCommand,
} from './backend-runtime';

import {
  runDeckCommand,
  runPlaybookCommand,
  runServiceCommand,
} from './collection-admin';
import { runBootstrapCommand } from './bootstrap';
import { runExportCommand, runImportCommand } from './export-import';
import { runImportFeedbackSignalsCommand } from './import-feedback-signals';
import { runDebugMcp } from './debug-mcp';
import { runDoctor, runStart } from './start';
import { runSetup, shouldStartAfterSetup } from './setup';
import { runOpenCommand } from './open';
import { shouldOpenDashboardByDefault } from './dashboard-open';
import { runStatus } from './status';
import { runStatusline } from './statusline';
import { runMenubar } from './menubar';
import { parseStopOptions, runStop } from './stop';
import { runReindexCommand, runStoreCommand } from './store';
import { runUpgrade } from './upgrade';
import { runInstall } from './install';
import { runUseCommand } from './use';
import { runDefaultCommand } from './default-deck';
import { runWorkerDecksCommand } from './worker-decks';
import { runRunCommand } from './run';
import { runDrainRuns } from './drain-runs';
import { runWakeCleanupEligibility } from './wake-cleanup-eligibility';
import { runMcpLaunch } from './mcp-launcher';
import { runExperimentCommand } from './experiment';
import { getAgentDeckVersion } from './version';
import { terminalColorsEnabled, terminalStyle } from './terminal-style';

type VaultManager = {
  create: (input: unknown) => Promise<unknown>;
  get: (id: string) => Promise<{ id: string; envName: string } | null>;
  list: () => Promise<Array<{ id: string; label: string; envName: string; scheme: string; hasSecret?: boolean }>>;
  rotate: (id: string, input: { value: string }) => Promise<unknown | null>;
  assertCredentialsOnDeck: (deckId: string, credentialIds: string[]) => Promise<void>;
  resolveEnvMap: (credentialIds: string[]) => Promise<Record<string, string>>;
  recordExecRun: (input: unknown) => Promise<unknown>;
};

function getVaultManager(): VaultManager {
  return createCredentialManager() as VaultManager;
}

function printUsage() {
  console.log(`Usage:
  agent-deck start [--daemon] [--open|--no-open] [--no-ui] [--force] [--port PORT] [--mcp-port PORT]
  agent-deck stop [--source NAME] [--detail TEXT]
  agent-deck status
  agent-deck open [--path /...]
  agent-deck statusline [--workspace <path>]
  agent-deck menubar
  agent-deck setup --client codex|cursor|claude|claude-desktop|muse [--scope global|project] [--start]
  agent-deck use <deck> [--client cursor|claude|codex|muse|both] [--refresh] [--mcp-port PORT]
  agent-deck default [<deck>] [--clear]
  agent-deck worker-decks <deck> [<worker-deck>...|--clear]
  agent-deck run <deck> --client claude|codex|cursor|muse --cwd <dir> (--prompt <text>|--prompt-file <path>) [--tools readonly|edit] [--log <path>] [--resume <sessionId>] [--detach]
  agent-deck run status <runId> [--json]
  agent-deck run log <runId> [--tail <n>] [--follow] [--json]
  agent-deck run list [--json] [--limit <n>]
  agent-deck drain-runs --timeout <seconds> [--hold <seconds>] | --release
    Before a planned restart: close run admission and wait for daemon-managed runs to finish.
  agent-deck wake-cleanup-eligibility --runs <runId,runId,...>
    Host-only: which run ids are safe for agent-box wake-claim cleanup (JSON).
  agent-deck install [--to VERSION] [--migrate-cli] [--purge-global]
  agent-deck upgrade [--check] [--to VERSION] [--scan DIR]...
  agent-deck doctor
  agent-deck debug-mcp
  agent-deck --version
  agent-deck credential add <id> --env-name ENV_NAME --scheme bearer|header|http_basic_user [--label LABEL] [--header-name NAME] [--tags tag1,tag2]
  agent-deck credential list
  agent-deck credential rotate <id>
  agent-deck service list|delete <id>
  agent-deck playbook list|delete <id>
  agent-deck deck list|delete <id>
  agent-deck export all --output <path>
  agent-deck export deck <uuid> --output <path>
  agent-deck import <path>
  agent-deck reindex
  agent-deck store migrate [--dry-run] [--force]
  agent-deck import-feedback-signals <transcript-dir> [--backend-url URL] [--output <path>]
  agent-deck bootstrap [--host claude|cursor|all] [--workspace <path>] [--since <date>] [--limit <n>] [--out <dir>]
    Mine local Claude Code session history into playbook-proposal digests (offline).
  agent-deck experiment evaluate <manifest.json> [--json]
    Deterministically compare frozen baseline/candidate outputs and absolute artifact complexity.
  agent-deck exec [--deck DECK_ID] [--connections cred_a,cred_b] [--dry-run] -- <command...>`);
}

const TOP_LEVEL_COMMANDS = [
  'start',
  'stop',
  'status',
  'open',
  'statusline',
  'menubar',
  'setup',
  'use',
  'default',
  'worker-decks',
  'run',
  'drain-runs',
  'wake-cleanup-eligibility',
  'install',
  'upgrade',
  'doctor',
  'debug-mcp',
  'credential',
  'service',
  'playbook',
  'deck',
  'export',
  'import',
  'reindex',
  'store',
  'import-feedback-signals',
  'bootstrap',
  'experiment',
  'exec',
] as const;

function editDistance(left: string, right: string): number {
  const rows = Array.from({ length: left.length + 1 }, () =>
    Array.from({ length: right.length + 1 }, () => 0),
  );
  for (let leftIndex = 0; leftIndex <= left.length; leftIndex += 1) {
    rows[leftIndex][0] = leftIndex;
  }
  for (let rightIndex = 0; rightIndex <= right.length; rightIndex += 1) {
    rows[0][rightIndex] = rightIndex;
  }
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      const substitutionCost = left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1;
      rows[leftIndex][rightIndex] = Math.min(
        rows[leftIndex][rightIndex - 1] + 1,
        rows[leftIndex - 1][rightIndex] + 1,
        rows[leftIndex - 1][rightIndex - 1] + substitutionCost,
      );
      if (
        leftIndex > 1 &&
        rightIndex > 1 &&
        left[leftIndex - 1] === right[rightIndex - 2] &&
        left[leftIndex - 2] === right[rightIndex - 1]
      ) {
        rows[leftIndex][rightIndex] = Math.min(
          rows[leftIndex][rightIndex],
          rows[leftIndex - 2][rightIndex - 2] + 1,
        );
      }
    }
  }
  return rows[left.length][right.length];
}

export function suggestTopLevelCommand(command: string): string | null {
  let nearest: string | null = null;
  let nearestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of TOP_LEVEL_COMMANDS) {
    const distance = editDistance(command, candidate);
    if (distance < nearestDistance) {
      nearest = candidate;
      nearestDistance = distance;
    }
  }
  const threshold = Math.max(1, Math.floor(command.length / 3));
  return nearestDistance <= threshold ? nearest : null;
}

function quoteShellArg(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function printUnknownCommand(command: string, rest: string[]): void {
  const color = terminalColorsEnabled(process.stderr);
  console.error(`${terminalStyle.error('Unknown command:', color)} ${command}`);
  const suggestion = suggestTopLevelCommand(command);
  if (suggestion) {
    const corrected = ['agent-deck', suggestion, ...rest].map(quoteShellArg).join(' ');
    console.error(`Did you mean: ${terminalStyle.command(corrected, color)}`);
  }
  console.error(terminalStyle.dim('Run agent-deck --help to see all commands.', color));
}

export async function runCredentialAdd(args: string[]): Promise<number> {
  const id = args[0];
  if (!id) {
    console.error('Missing credential id (expected cred_<slug>)');
    return 1;
  }

  let envName = '';
  let scheme: 'bearer' | 'header' | 'http_basic_user' = 'bearer';
  let label = id;
  let headerName: string | undefined;
  let tags: string[] = [];

  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--env-name') {
      envName = args[++i] ?? '';
    } else if (arg === '--scheme') {
      scheme = (args[++i] ?? 'bearer') as typeof scheme;
    } else if (arg === '--label') {
      label = args[++i] ?? id;
    } else if (arg === '--header-name') {
      headerName = args[++i];
    } else if (arg === '--tags') {
      tags = (args[++i] ?? '').split(',').map((tag) => tag.trim()).filter(Boolean);
    }
  }

  if (!envName) {
    console.error('--env-name is required');
    return 1;
  }

  const value = await readSecretFromStdin(`Enter secret value for ${id}: `);
  if (!value) {
    console.error('Secret value is required');
    return 1;
  }

  const manager = getVaultManager();
  await manager.create({
    id,
    label,
    scheme,
    headerName,
    envName,
    tags,
    value,
  });

  console.log(`Credential ${id} saved to vault`);
  return 0;
}

export async function runCredentialList(): Promise<number> {
  const manager = getVaultManager();
  const credentials = await manager.list();

  if (credentials.length === 0) {
    console.log('No credentials registered');
    return 0;
  }

  for (const credential of credentials) {
    console.log(
      `${credential.id}\t${credential.label}\t${credential.envName}\t${credential.scheme}\tsecret=${credential.hasSecret ? 'yes' : 'no'}`,
    );
  }

  return 0;
}

export async function runCredentialRotate(id: string): Promise<number> {
  if (!id) {
    console.error('Missing credential id');
    return 1;
  }

  const value = await readSecretFromStdin(`Enter new secret value for ${id}: `);
  if (!value) {
    console.error('Secret value is required');
    return 1;
  }

  const manager = getVaultManager();
  const rotated = await manager.rotate(id, { value });
  if (!rotated) {
    console.error(`Credential not found: ${id}`);
    return 1;
  }

  console.log(`Credential ${id} rotated`);
  return 0;
}

export async function runExec(args: string[]): Promise<number> {
  let deckId: string | undefined;
  let connectionsArg: string | undefined;
  let dryRun = false;
  const commandStart = args.indexOf('--');

  let optionArgs = commandStart === -1 ? args : args.slice(0, commandStart);
  const commandArgs = commandStart === -1 ? [] : args.slice(commandStart + 1);

  for (let i = 0; i < optionArgs.length; i += 1) {
    const arg = optionArgs[i];
    if (arg === '--deck') {
      deckId = optionArgs[++i];
    } else if (arg === '--connections') {
      connectionsArg = optionArgs[++i];
    } else if (arg === '--dry-run') {
      dryRun = true;
    }
  }

  if (commandArgs.length === 0) {
    console.error('Missing command after --');
    return 1;
  }

  const credentialIds = parseConnections(connectionsArg);
  if (credentialIds.length === 0) {
    console.error('--connections is required (comma-separated credential ids)');
    return 1;
  }

  const manager = getVaultManager();
  const startedAt = new Date().toISOString();
  const command = commandArgs.join(' ');

  if (deckId) {
    try {
      await manager.assertCredentialsOnDeck(deckId, credentialIds);
    } catch (error) {
      console.error(error instanceof Error ? error.message : error);
      return 1;
    }
  }

  if (dryRun) {
    const credentials = await Promise.all(credentialIds.map((id) => manager.get(id)));
    console.log('Dry run — would inject environment variables:');
    for (const credential of credentials) {
      if (!credential) {
        console.error(`Credential not found`);
        return 1;
      }
      console.log(`  ${credential.envName}=<secret from ${credential.id}>`);
    }
    console.log(`Would run: ${command}`);
    return 0;
  }

  const env = await manager.resolveEnvMap(credentialIds);
  const [cmd, ...cmdArgs] = commandArgs;
  const exitCode = await runCommand(cmd, cmdArgs, env);

  await manager.recordExecRun({
    deckId,
    command,
    credentialIds,
    exitCode,
    startedAt,
    finishedAt: new Date().toISOString(),
  });

  return exitCode;
}

export async function runCredentialCommand(args: string[]): Promise<number> {
  const subcommand = args[0];

  switch (subcommand) {
    case 'add':
      return runCredentialAdd(args.slice(1));
    case 'list':
      return runCredentialList();
    case 'rotate':
      return runCredentialRotate(args[1]);
    default:
      printUsage();
      return 1;
  }
}

export async function runCli(argv: string[]): Promise<number> {
  const [, , command, ...rest] = argv;

  if (command === '--version' || command === '-V' || command === '-v') {
    console.log(getAgentDeckVersion());
    return 0;
  }
  if (command === '--help' || command === '-h' || command === 'help') {
    printUsage();
    return 0;
  }

  switch (command) {
    case 'start': {
      let openBrowser = shouldOpenDashboardByDefault();
      let skipUi = false;
      let force = false;
      let daemon = false;
      let supervisor = false;
      let backendPort: number | undefined;
      let mcpPort: number | undefined;

      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i];
        if (arg === '--open') {
          openBrowser = true;
        } else if (arg === '--no-open') {
          openBrowser = false;
        } else if (arg === '--no-ui') {
          skipUi = true;
        } else if (arg === '--force') {
          force = true;
        } else if (arg === '--daemon') {
          daemon = true;
        } else if (arg === '--_supervisor') {
          supervisor = true;
        } else if (arg === '--port') {
          backendPort = Number.parseInt(rest[++i] ?? '', 10);
        } else if (arg === '--mcp-port') {
          mcpPort = Number.parseInt(rest[++i] ?? '', 10);
        } else if (arg === '--help' || arg === '-h') {
          printUsage();
          return 0;
        }
      }

      return runStart({ openBrowser, skipUi, force, daemon, supervisor, backendPort, mcpPort });
    }
    case 'stop':
      // --source lets the menubar/dashboard/scripts name themselves in the log.
      return runStop(parseStopOptions(rest));
    case 'status':
      return runStatus();
    case 'open':
      return runOpenCommand(rest);
    case 'statusline':
      return runStatusline(rest);
    case 'menubar':
      return await runMenubar();
    case 'setup': {
      const code = await runSetup(rest);
      if (shouldStartAfterSetup(code)) {
        return runStart({
          daemon: true,
          openBrowser: shouldOpenDashboardByDefault(),
        });
      }
      return code;
    }
    case 'use':
      return runUseCommand(rest);
    case 'default':
      return runDefaultCommand(rest);
    case 'worker-decks':
      return runWorkerDecksCommand(rest);
    case 'run':
      return runRunCommand(rest);
    case 'drain-runs':
      return runDrainRuns(rest);
    case 'wake-cleanup-eligibility':
      return runWakeCleanupEligibility(rest);
    // NOT-566/567/572: retained stdio launcher for Claude Desktop
    // (plus legacy entries until `agent-deck upgrade` or `setup`/`use`
    // rewrites them). Hidden from usage — hosts invoke it, humans need not.
    case 'mcp-launch':
      return runMcpLaunch();
    case 'install':
      return runInstall(rest);
    case 'upgrade':
      return runUpgrade(rest);
    case 'doctor':
      return runDoctor();
    case 'debug-mcp':
      return runDebugMcp();
    case 'credential':
      return runCredentialCommand(rest);
    case 'service':
      return runServiceCommand(rest);
    case 'playbook':
      return runPlaybookCommand(rest);
    case 'deck':
      return runDeckCommand(rest);
    case 'export':
      return runExportCommand(rest);
    case 'import':
      return runImportCommand(rest);
    case 'reindex':
      return runReindexCommand(rest);
    case 'store':
      return runStoreCommand(rest);
    case 'import-feedback-signals':
      return runImportFeedbackSignalsCommand(rest);
    case 'bootstrap':
      return runBootstrapCommand(rest);
    case 'experiment':
      return runExperimentCommand(rest);
    case 'exec':
      return runExec(rest);
    default:
      if (command) {
        printUnknownCommand(command, rest);
        return 1;
      }
      printUsage();
      return 0;
  }
}
