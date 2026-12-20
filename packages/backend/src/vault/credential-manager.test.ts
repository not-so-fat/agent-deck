import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DatabaseManager } from '../models/database';
import { CredentialManager } from '../vault/credential-manager';
import {
  MemorySecretStore,
  createSecretStore,
} from '../vault/secret-store';
import {
  ONEPASSWORD_SERVICE_ACCOUNT_TOKEN_ENV_VAR,
  ONEPASSWORD_VAULT_ID_ENV_VAR,
  OnePasswordAuthError,
  OnePasswordConfigError,
  OnePasswordProviderError,
  OnePasswordSecretStore,
  OnePasswordThrottledError,
  OnePasswordVaultMismatchError,
  type OnePasswordVaultClient,
  type OnePasswordVaultItem,
} from '../vault/onepassword-secret-store';
import { DAEMON_ONLY_SECRET_ENV_VARS, workerEnv } from '../agent-run/worker-env';
import { CredentialYamlSync } from '../vault/yaml-sync';

class NoopYamlSync extends CredentialYamlSync {
  async write(): Promise<void> {}
  async remove(): Promise<void> {}
}

describe('CredentialManager', () => {
  let db: DatabaseManager;
  let manager: CredentialManager;

  beforeEach(() => {
    process.env.AGENT_DECK_SECRET_STORE = 'memory';
    db = new DatabaseManager(':memory:');
    manager = new CredentialManager(db, new MemorySecretStore(), new NoopYamlSync());
  });

  afterEach(() => {
    db.close();
    delete process.env.AGENT_DECK_SECRET_STORE;
  });

  it('creates credential metadata and stores secret in vault', async () => {
    const credential = await manager.create({
      id: 'cred_test',
      label: 'Test API',
      scheme: 'bearer',
      envName: 'TEST_API_KEY',
      value: 'secret-value',
      tags: ['test'],
    });

    expect(credential.id).toBe('cred_test');
    expect(credential.hasSecret).toBe(true);

    const listed = await manager.list();
    expect(listed).toHaveLength(1);
    expect(listed[0].envName).toBe('TEST_API_KEY');
  });

  it('resolves env map for exec without exposing values in metadata', async () => {
    await manager.create({
      id: 'cred_openai',
      label: 'OpenAI',
      scheme: 'bearer',
      envName: 'OPENAI_API_KEY',
      value: 'sk-test',
      tags: [],
    });

    const env = await manager.resolveEnvMap(['cred_openai']);
    expect(env.OPENAI_API_KEY).toBe('sk-test');
  });

  it('rotate stores secret and reports hasSecret after metadata-only credential', async () => {
    await db.createCredential({
      id: 'cred_orphan',
      label: 'Orphan',
      scheme: 'bearer',
      envName: 'ORPHAN_API_KEY',
      keychainAccount: 'cred_orphan',
      tags: [],
      hasSecret: false,
    });

    const before = await manager.list();
    expect(before[0].hasSecret).toBe(false);

    const rotated = await manager.rotate('cred_orphan', { value: 'stored-now' });
    expect(rotated?.hasSecret).toBe(true);

    const after = await manager.get('cred_orphan');
    expect(after?.hasSecret).toBe(true);
  });

  it('records exec runs with credential ids only', async () => {
    await manager.create({
      id: 'cred_slack',
      label: 'Slack',
      scheme: 'bearer',
      envName: 'SLACK_BOT_TOKEN',
      value: 'xoxb-test',
      tags: [],
    });

    const run = await manager.recordExecRun({
      command: 'echo hello',
      credentialIds: ['cred_slack'],
      exitCode: 0,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    });

    expect(run.credentialIds).toEqual(['cred_slack']);
    expect(run.command).toBe('echo hello');
  });

  // NOT-1285: the one added scenario for the dedicated-vault 1Password
  // store. Uses a mock provider and virtual time (injected sleep) only.
  it('NOT-1285: 1Password store round-trips, pins one vault, bounds throttling retries, fails closed without fallback, and keeps sentinels out of local mode, worker env, and logs', async () => {
    const TOKEN_SENTINEL = 'ops_sentinel_service_token_not_a_real_secret';
    const CARD_SECRET = 'sk-card-sentinel-value-not-real';
    const FOREIGN_SECRET = 'foreign-vault-secret-sentinel';
    const VAULT_ID = 'vault-dedicated-agent-deck';
    const OTHER_VAULT_ID = 'vault-someone-else';

    class MockOnePasswordClient implements OnePasswordVaultClient {
      readonly items = new Map<string, OnePasswordVaultItem>();
      readonly vaultIdsSeen: string[] = [];
      calls = 0;
      failMode: 'none' | 'throttle' | 'auth' = 'none';
      foreignItem: OnePasswordVaultItem | null = null;

      private gate(vaultId: string): void {
        this.calls += 1;
        this.vaultIdsSeen.push(vaultId);
        if (this.failMode === 'throttle') {
          throw new OnePasswordProviderError(
            '1Password provider request failed (status 429).',
            { status: 429, retryable: true },
          );
        }
        if (this.failMode === 'auth') {
          throw new OnePasswordProviderError(
            '1Password provider request failed (status 401).',
            { status: 401 },
          );
        }
      }

      async getItemByTitle(
        vaultId: string,
        title: string,
      ): Promise<OnePasswordVaultItem | null> {
        this.gate(vaultId);
        if (this.foreignItem && this.foreignItem.title === title) {
          return { ...this.foreignItem };
        }
        const item = this.items.get(`${vaultId}::${title}`);
        return item ? { ...item } : null;
      }

      async createItem(
        vaultId: string,
        title: string,
        value: string,
      ): Promise<OnePasswordVaultItem> {
        this.gate(vaultId);
        const item: OnePasswordVaultItem = {
          id: `item-${title}`,
          vaultId,
          title,
          value,
        };
        this.items.set(`${vaultId}::${title}`, item);
        return { ...item };
      }

      async updateItem(
        vaultId: string,
        itemId: string,
        title: string,
        value: string,
      ): Promise<OnePasswordVaultItem> {
        this.gate(vaultId);
        const item: OnePasswordVaultItem = { id: itemId, vaultId, title, value };
        this.items.set(`${vaultId}::${title}`, item);
        return { ...item };
      }

      async deleteItem(vaultId: string, itemId: string): Promise<void> {
        this.gate(vaultId);
        for (const [key, item] of this.items) {
          if (item.id === itemId) {
            this.items.delete(key);
          }
        }
      }
    }

    const envKeys = [
      ONEPASSWORD_SERVICE_ACCOUNT_TOKEN_ENV_VAR,
      ONEPASSWORD_VAULT_ID_ENV_VAR,
      'AGENT_DECK_ONEPASSWORD_CONNECT_URL',
      'AGENT_DECK_SECRET_STORE',
    ] as const;
    const savedEnv = new Map(envKeys.map((key) => [key, process.env[key]]));
    const logLines: string[] = [];
    const capture = (...args: unknown[]) => {
      logLines.push(args.map((arg) => String(arg)).join(' '));
    };
    const consoleSpies = [
      vi.spyOn(console, 'log').mockImplementation(capture),
      vi.spyOn(console, 'warn').mockImplementation(capture),
      vi.spyOn(console, 'error').mockImplementation(capture),
    ];
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('network disabled in test'));
    const delays: number[] = [];
    const mock = new MockOnePasswordClient();
    let db2: DatabaseManager | undefined;
    const errorOf = async (promise: Promise<unknown>): Promise<Error> =>
      promise.then(
        () => new Error('expected the operation to reject'),
        (error: unknown) => error as Error,
      );

    try {
      process.env[ONEPASSWORD_SERVICE_ACCOUNT_TOKEN_ENV_VAR] = TOKEN_SENTINEL;
      process.env[ONEPASSWORD_VAULT_ID_ENV_VAR] = VAULT_ID;

      // Local mode: zero provider calls, sentinel token stripped from the
      // worker config, and neither sentinel in logs.
      process.env.AGENT_DECK_SECRET_STORE = 'memory';
      expect(createSecretStore()).toBeInstanceOf(MemorySecretStore);
      await manager.create({
        id: 'cred_local_boundary',
        label: 'Local Boundary',
        scheme: 'bearer',
        envName: 'LOCAL_BOUNDARY_KEY',
        value: CARD_SECRET,
        tags: [],
      });
      expect(await manager.resolveEnvMap(['cred_local_boundary'])).toEqual({
        LOCAL_BOUNDARY_KEY: CARD_SECRET,
      });
      expect(mock.calls).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(DAEMON_ONLY_SECRET_ENV_VARS).toContain(
        ONEPASSWORD_SERVICE_ACCOUNT_TOKEN_ENV_VAR,
      );
      const worker = workerEnv(process.env);
      expect(worker[ONEPASSWORD_SERVICE_ACCOUNT_TOKEN_ENV_VAR]).toBeUndefined();
      expect(Object.values(worker)).not.toContain(TOKEN_SENTINEL);
      expect(logLines.join('\n')).not.toContain(TOKEN_SENTINEL);
      expect(logLines.join('\n')).not.toContain(CARD_SECRET);

      // Opt-in factory wiring: selecting 1Password builds the store (no
      // network on construction); removing credentials surfaces a config
      // error naming the variable, never the sentinel.
      process.env.AGENT_DECK_SECRET_STORE = 'onepassword';
      expect(createSecretStore()).toBeInstanceOf(OnePasswordSecretStore);
      expect(fetchSpy).not.toHaveBeenCalled();
      delete process.env[ONEPASSWORD_SERVICE_ACCOUNT_TOKEN_ENV_VAR];
      const missingCreds = (() => {
        try {
          createSecretStore();
          return new Error('expected createSecretStore to throw');
        } catch (error) {
          return error as Error;
        }
      })();
      expect(missingCreds).toBeInstanceOf(OnePasswordConfigError);
      expect(missingCreds.message).toContain(
        ONEPASSWORD_SERVICE_ACCOUNT_TOKEN_ENV_VAR,
      );
      expect(missingCreds.message).not.toContain(TOKEN_SENTINEL);
      process.env[ONEPASSWORD_SERVICE_ACCOUNT_TOKEN_ENV_VAR] = TOKEN_SENTINEL;
      expect(
        () =>
          new OnePasswordSecretStore({
            vaultId: VAULT_ID,
            serviceAccountToken: '',
          }),
      ).toThrow(OnePasswordConfigError);
      expect(
        () => new OnePasswordSecretStore({ client: mock, vaultId: '' }),
      ).toThrow(OnePasswordConfigError);

      // Mock provider round-trips all four methods in the one pinned vault.
      const store = new OnePasswordSecretStore({
        vaultId: VAULT_ID,
        client: mock,
        sleep: async (ms) => {
          delays.push(ms);
        },
      });
      expect(await store.has('cred_1pass')).toBe(false);
      expect(await store.get('cred_1pass')).toBeNull();
      await store.set('cred_1pass', CARD_SECRET);
      expect(await store.has('cred_1pass')).toBe(true);
      expect(await store.get('cred_1pass')).toBe(CARD_SECRET);
      await store.set('cred_1pass', 'rotated-op-value');
      expect(await store.get('cred_1pass')).toBe('rotated-op-value');
      await store.delete('cred_1pass');
      expect(await store.has('cred_1pass')).toBe(false);
      expect(await store.get('cred_1pass')).toBeNull();
      await store.delete('cred_1pass');
      expect(mock.vaultIdsSeen.length).toBeGreaterThan(0);
      expect(mock.vaultIdsSeen.every((vaultId) => vaultId === VAULT_ID)).toBe(true);

      // An item belonging to another vault is rejected fail-closed.
      mock.foreignItem = {
        id: 'item-foreign',
        vaultId: OTHER_VAULT_ID,
        title: 'cred_foreign',
        value: FOREIGN_SECRET,
      };
      const mismatch = await errorOf(store.get('cred_foreign'));
      expect(mismatch).toBeInstanceOf(OnePasswordVaultMismatchError);
      expect(mismatch.message).not.toContain(FOREIGN_SECRET);
      expect(mismatch.message).not.toContain(TOKEN_SENTINEL);
      await expect(store.has('cred_foreign')).rejects.toBeInstanceOf(
        OnePasswordVaultMismatchError,
      );
      mock.foreignItem = null;

      // Throttling: exactly 2 retries after the first attempt (virtual
      // time), then surfaced — with no secret or token in the message.
      mock.failMode = 'throttle';
      const callsBeforeThrottle = mock.calls;
      const delaysBeforeThrottle = delays.length;
      const throttled = await errorOf(store.get('cred_1pass'));
      expect(throttled).toBeInstanceOf(OnePasswordThrottledError);
      expect(mock.calls - callsBeforeThrottle).toBe(3);
      expect(delays.length - delaysBeforeThrottle).toBe(2);
      expect(delays.slice(delaysBeforeThrottle).every((ms) => ms > 0)).toBe(true);
      expect(throttled.message).not.toContain(CARD_SECRET);
      expect(throttled.message).not.toContain(TOKEN_SENTINEL);

      // Rejected credentials surface immediately, without retries.
      mock.failMode = 'auth';
      const callsBeforeAuth = mock.calls;
      const delaysBeforeAuth = delays.length;
      await expect(store.get('cred_1pass')).rejects.toBeInstanceOf(
        OnePasswordAuthError,
      );
      expect(mock.calls - callsBeforeAuth).toBe(1);
      expect(delays.length).toBe(delaysBeforeAuth);
      mock.failMode = 'none';

      // Through CredentialManager: success resolves; a throttled rotate or
      // create leaves the existing secret and database untouched (no
      // plaintext fallback write anywhere).
      db2 = new DatabaseManager(':memory:');
      const opManager = new CredentialManager(db2, store, new NoopYamlSync());
      await opManager.create({
        id: 'cred_op',
        label: 'OnePassword API',
        scheme: 'bearer',
        envName: 'OP_API_KEY',
        value: CARD_SECRET,
        tags: [],
      });
      expect(await opManager.resolveEnvMap(['cred_op'])).toEqual({
        OP_API_KEY: CARD_SECRET,
      });
      mock.failMode = 'throttle';
      await expect(
        opManager.rotate('cred_op', { value: 'should-not-land-value' }),
      ).rejects.toBeInstanceOf(OnePasswordThrottledError);
      await expect(
        opManager.create({
          id: 'cred_op_new',
          label: 'Should Not Land',
          scheme: 'bearer',
          envName: 'OP_NEW_KEY',
          value: 'should-not-land-value',
          tags: [],
        }),
      ).rejects.toBeInstanceOf(OnePasswordThrottledError);
      mock.failMode = 'none';
      expect(await opManager.resolveEnvMap(['cred_op'])).toEqual({
        OP_API_KEY: CARD_SECRET,
      });
      expect((await opManager.list()).map((credential) => credential.id)).toEqual([
        'cred_op',
      ]);
      expect(
        [...mock.items.keys()].some((key) => key.endsWith('::cred_op_new')),
      ).toBe(false);
      await opManager.delete('cred_op');
      expect(await store.get('cred_op')).toBeNull();

      // Boundary assertions over everything captured during the scenario.
      expect(fetchSpy).not.toHaveBeenCalled();
      const logs = logLines.join('\n');
      expect(logs).not.toContain(TOKEN_SENTINEL);
      expect(logs).not.toContain(CARD_SECRET);
      expect(logs).not.toContain(FOREIGN_SECRET);
      expect(logs).not.toContain('should-not-land-value');
      const finalWorkerEnv = workerEnv(process.env);
      expect(
        finalWorkerEnv[ONEPASSWORD_SERVICE_ACCOUNT_TOKEN_ENV_VAR],
      ).toBeUndefined();
      expect(Object.values(finalWorkerEnv)).not.toContain(TOKEN_SENTINEL);
    } finally {
      db2?.close();
      for (const spy of [...consoleSpies, fetchSpy]) {
        spy.mockRestore();
      }
      for (const key of envKeys) {
        const saved = savedEnv.get(key);
        if (saved === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = saved;
        }
      }
    }
  });
});
