import { spawn } from 'node:child_process';
import readline from 'node:readline';

import { workerEnv, type RunnerGrantProvider } from '@agent-deck/backend/agent-run';

import { getCliPackageRoot } from './paths';

export function createCredentialManager(): unknown {
  const cliRuntime = require.resolve('@agent-deck/backend/cli-runtime', {
    paths: [getCliPackageRoot()],
  });
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createCliCredentialManager } = require(cliRuntime) as {
    createCliCredentialManager: () => unknown;
  };
  return createCliCredentialManager();
}

export type CliCollectionAdmin = {
  deleteService(id: string): Promise<{ ok: true } | { ok: false; error: string }>;
  deletePlaybook(id: string): Promise<{ ok: true } | { ok: false; error: string }>;
  deleteDeck(id: string): Promise<{ ok: true } | { ok: false; error: string }>;
  listServices(): Promise<Array<{ id: string; name: string; type: string }>>;
  listPlaybooks(): Promise<Array<{ id: string; title: string }>>;
  listDecks(): Promise<Array<{ id: string; name: string }>>;
  resolveDeck(ref: string): Promise<{ id: string; name: string } | null>;
  listDeckPlaybookStubs(
    deckId: string,
  ): Promise<Array<{ id: string; title: string; triggers: string[] }>>;
  resolvePlaybookPin(input: {
    playbookId: string;
    versionId: string;
    deckId: string;
  }): Promise<{ versionPlaybookId: string | null; playbookOnDeck: boolean }>;
};

export function createCollectionAdmin(): CliCollectionAdmin {
  const cliRuntime = require.resolve('@agent-deck/backend/cli-runtime', {
    paths: [getCliPackageRoot()],
  });
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createCliCollectionAdmin } = require(cliRuntime) as {
    createCliCollectionAdmin: () => CliCollectionAdmin;
  };
  return createCliCollectionAdmin();
}

export type CliExportImport = {
  exportToFile(
    outputPath: string,
    request: { scope?: 'collection' | 'deck'; deckId?: string },
  ): Promise<
    | { ok: true; bundle: { services: unknown[]; playbooks: unknown[]; decks: unknown[] } }
    | { ok: false; error: string }
  >;
  importFromFile(
    inputPath: string,
  ): Promise<
    | {
        ok: true;
        report: {
          status: string;
          counts: {
            services: { created: number; reused: number };
            playbooks: { created: number; reused: number };
            decks: { created: number; reused: number };
          };
          servicesNeedingOauth: string[];
          warnings: string[];
          idMap: Record<string, string>;
        };
      }
    | { ok: false; error: string }
  >;
};

/**
 * NOT-1279: lazy per-run scoped-grant provider for Runner forwarding.
 * Constructing the wrapper loads nothing; the cli-runtime factory (and
 * its database) load on the first issuance/renewal.
 */
export function createCliRunnerGrantProvider(): RunnerGrantProvider {
  let provider: RunnerGrantProvider | null = null;
  const ensure = (): RunnerGrantProvider => {
    if (!provider) {
      const cliRuntime = require.resolve('@agent-deck/backend/cli-runtime', {
        paths: [getCliPackageRoot()],
      });
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { createCliRunnerGrantProvider: create } = require(cliRuntime) as {
        createCliRunnerGrantProvider: () => RunnerGrantProvider;
      };
      provider = create();
    }
    return provider;
  };
  return {
    issueForRun: (input) => ensure().issueForRun(input),
    credentialForRun: (runId, current) => ensure().credentialForRun(runId, current),
  };
}

export function createExportImport(): CliExportImport {
  const cliRuntime = require.resolve('@agent-deck/backend/cli-runtime', {
    paths: [getCliPackageRoot()],
  });
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createCliExportImport } = require(cliRuntime) as {
    createCliExportImport: () => CliExportImport;
  };
  return createCliExportImport();
}

export type CliStore = {
  migrate(opts?: { dryRun?: boolean; force?: boolean }): Promise<{
    wrote: {
      playbooks: number;
      services: number;
      credentials: number;
      decks: number;
    };
    dryRun: boolean;
    paths: string[];
  }>;
  reindex(): Promise<
    | {
        ok: true;
        counts: {
          playbooks: number;
          services: number;
          credentials: number;
          decks: number;
        };
        warnings: string[];
        contentHash: string;
      }
    | { ok: false; error: string; conflicts?: unknown[] }
  >;
};

export function createStore(): CliStore {
  const cliRuntime = require.resolve('@agent-deck/backend/cli-runtime', {
    paths: [getCliPackageRoot()],
  });
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createCliStore } = require(cliRuntime) as {
    createCliStore: () => CliStore;
  };
  return createCliStore();
}

export type LastReindexRecord = {
  at: string;
  ok: boolean;
  error?: string;
  warnings: string[];
};

/**
 * Last reindex outcome for status/doctor, or null when nothing was recorded (or
 * the backend/database cannot be read). Callers print nothing for null: the rest
 * of the diagnostic — including doctor's own backend and sqlite checks — has to
 * keep running when the store cannot be reached.
 */
export function readLastReindex(): LastReindexRecord | null {
  try {
    const cliRuntime = require.resolve('@agent-deck/backend/cli-runtime', {
      paths: [getCliPackageRoot()],
    });
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { readLastStoreReindex } = require(cliRuntime) as {
      readLastStoreReindex: () => LastReindexRecord | null;
    };
    return readLastStoreReindex();
  } catch {
    return null;
  }
}

export function parseConnections(value: string | undefined): string[] {
  if (!value?.trim()) {
    return [];
  }
  return value.split(',').map((part) => part.trim()).filter(Boolean);
}

export async function readSecretFromStdin(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString('utf8').trim();
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    rl.question(prompt, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

export function runCommand(
  command: string,
  args: string[],
  env: Record<string, string>,
): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      env: { ...workerEnv(), ...env },
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });

    child.on('error', () => resolve(1));
    child.on('close', (code) => resolve(code ?? 1));
  });
}
