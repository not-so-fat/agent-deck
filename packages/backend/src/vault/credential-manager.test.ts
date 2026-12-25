import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseManager } from '../models/database';
import { CredentialManager } from '../vault/credential-manager';
import {
  MemorySecretStore,
  createSecretStore,
} from '../vault/secret-store';
import {
  ONEPASSWORD_CONNECT_TOKEN_ENV_VAR,
  ONEPASSWORD_CONNECT_URL_ENV_VAR,
  ONEPASSWORD_SDK_SECRET_STORE_NAME,
  ONEPASSWORD_SERVICE_ACCOUNT_TOKEN_ENV_VAR,
  ONEPASSWORD_VAULT_ID_ENV_VAR,
  OnePasswordAuthError,
  OnePasswordConfigError,
  OnePasswordProviderError,
  OnePasswordSecretStore,
  OnePasswordThrottledError,
  OnePasswordVaultMismatchError,
  type OnePasswordSdkClientLike,
  type OnePasswordVaultClient,
  type OnePasswordVaultItem,
} from '../vault/onepassword-secret-store';
import { DAEMON_ONLY_SECRET_ENV_VARS, workerEnv } from '../agent-run/worker-env';
import { assessReadiness } from '../server/health';
import { CredentialYamlSync } from '../vault/yaml-sync';
import { type Service } from '@agent-deck/shared';
import { sanitizeServiceForAgent } from '../lib/client-scope';
import { serializeService, storeServiceFromDb } from '../store/service-codec';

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
      // Keyed by item id, like the real provider: titles are not unique,
      // so a repeated create for one title yields two items.
      readonly items = new Map<string, OnePasswordVaultItem>();
      readonly vaultIdsSeen: string[] = [];
      calls = 0;
      createCalls = 0;
      // When set, the next create commits the item and then loses the
      // response (retryable network error), modelling a POST that
      // Connect applied before the client saw the reply.
      dropNextCreateResponse = false;
      failMode: 'none' | 'throttle' | 'auth' = 'none';
      foreignItem: OnePasswordVaultItem | null = null;
      private createSeq = 0;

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
        const item = [...this.items.values()].find(
          (candidate) => candidate.vaultId === vaultId && candidate.title === title,
        );
        return item ? { ...item } : null;
      }

      async createItem(
        vaultId: string,
        title: string,
        value: string,
      ): Promise<OnePasswordVaultItem> {
        this.gate(vaultId);
        this.createCalls += 1;
        const item: OnePasswordVaultItem = {
          id: `item-${title}-${++this.createSeq}`,
          vaultId,
          title,
          value,
        };
        this.items.set(item.id, item);
        if (this.dropNextCreateResponse) {
          this.dropNextCreateResponse = false;
          throw new OnePasswordProviderError(
            '1Password provider request failed (network error).',
            { retryable: true },
          );
        }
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
        this.items.set(item.id, item);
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

    const CONNECT_URL = 'https://connect.example.internal';
    const envKeys = [
      ONEPASSWORD_CONNECT_TOKEN_ENV_VAR,
      ONEPASSWORD_VAULT_ID_ENV_VAR,
      ONEPASSWORD_CONNECT_URL_ENV_VAR,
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
      process.env[ONEPASSWORD_CONNECT_TOKEN_ENV_VAR] = TOKEN_SENTINEL;
      process.env[ONEPASSWORD_VAULT_ID_ENV_VAR] = VAULT_ID;
      process.env[ONEPASSWORD_CONNECT_URL_ENV_VAR] = CONNECT_URL;

      // Local mode: zero provider calls, both sentinels stripped from the
      // worker config and absent from metadata diagnostics and logs.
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
        ONEPASSWORD_CONNECT_TOKEN_ENV_VAR,
      );
      const worker = workerEnv(process.env);
      expect(worker[ONEPASSWORD_CONNECT_TOKEN_ENV_VAR]).toBeUndefined();
      expect(Object.values(worker)).not.toContain(TOKEN_SENTINEL);
      expect(Object.values(worker)).not.toContain(CARD_SECRET);
      expect(JSON.stringify(worker)).not.toContain(TOKEN_SENTINEL);
      expect(JSON.stringify(worker)).not.toContain(CARD_SECRET);
      const localDiagnostics = JSON.stringify(await manager.list());
      expect(localDiagnostics).not.toContain(TOKEN_SENTINEL);
      expect(localDiagnostics).not.toContain(CARD_SECRET);
      expect(logLines.join('\n')).not.toContain(TOKEN_SENTINEL);
      expect(logLines.join('\n')).not.toContain(CARD_SECRET);

      // Opt-in factory wiring: selecting 1Password builds the store (no
      // network on construction); removing credentials surfaces a config
      // error naming the variable, never the sentinel.
      process.env.AGENT_DECK_SECRET_STORE = 'onepassword';
      expect(createSecretStore()).toBeInstanceOf(OnePasswordSecretStore);
      expect(fetchSpy).not.toHaveBeenCalled();
      delete process.env[ONEPASSWORD_CONNECT_TOKEN_ENV_VAR];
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
        ONEPASSWORD_CONNECT_TOKEN_ENV_VAR,
      );
      expect(missingCreds.message).not.toContain(TOKEN_SENTINEL);
      process.env[ONEPASSWORD_CONNECT_TOKEN_ENV_VAR] = TOKEN_SENTINEL;
      // The Connect URL is required too — there is no hosted default for a
      // service-account token to be (mis)sent against.
      delete process.env[ONEPASSWORD_CONNECT_URL_ENV_VAR];
      const missingUrl = (() => {
        try {
          createSecretStore();
          return new Error('expected createSecretStore to throw');
        } catch (error) {
          return error as Error;
        }
      })();
      expect(missingUrl).toBeInstanceOf(OnePasswordConfigError);
      expect(missingUrl.message).toContain(
        ONEPASSWORD_CONNECT_URL_ENV_VAR,
      );
      expect(missingUrl.message).not.toContain(TOKEN_SENTINEL);
      process.env[ONEPASSWORD_CONNECT_URL_ENV_VAR] = CONNECT_URL;
      expect(
        () =>
          new OnePasswordSecretStore({
            vaultId: VAULT_ID,
            connectToken: '',
            connectUrl: CONNECT_URL,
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

      // Ambiguous create: the provider commits the POST but the response
      // is lost. The retry must reconcile by title lookup and adopt the
      // committed item — a blind second POST would leave a duplicate
      // secret behind that delete() (first title match only) misses.
      mock.dropNextCreateResponse = true;
      const createsBeforeAmbiguous = mock.createCalls;
      await store.set('cred_ambiguous', CARD_SECRET);
      expect(mock.createCalls - createsBeforeAmbiguous).toBe(1);
      expect(
        [...mock.items.values()].filter((item) => item.title === 'cred_ambiguous'),
      ).toHaveLength(1);
      expect(await store.get('cred_ambiguous')).toBe(CARD_SECRET);
      await store.delete('cred_ambiguous');
      expect(await store.has('cred_ambiguous')).toBe(false);
      expect(
        [...mock.items.values()].filter((item) => item.title === 'cred_ambiguous'),
      ).toHaveLength(0);

      // Default Connect client against a fetch double: the real config
      // shape (Connect URL + Connect token + pinned vault) round-trips,
      // title lookup lists first and addresses details by UUID only, and
      // every request carries the Connect token to the Connect server.
      const connectRequests: Array<{
        url: string;
        method: string;
        auth: string | undefined;
      }> = [];
      const connectItems = new Map<
        string,
        { id: string; vaultId: string; title: string; value: string }
      >();
      let connectCreateSeq = 0;
      let connectPostCount = 0;
      // When set, the next POST commits the item and then loses the
      // response (fetch rejects), modelling response loss after commit.
      let dropNextConnectPost = false;
      const connectFetch = (async (
        input: unknown,
        init?: {
          method?: string;
          headers?: Record<string, string>;
          body?: string;
        },
      ) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        connectRequests.push({ url, method, auth: init?.headers?.Authorization });
        const respond = (status: number, body?: unknown) => ({
          ok: status >= 200 && status < 300,
          status,
          headers: { get: () => null },
          json: async () => body ?? null,
        });
        const detailsOf = (item: { id: string; vaultId: string; title: string; value: string }) => ({
          id: item.id,
          title: item.title,
          vault: { id: item.vaultId },
          fields: [{ label: 'value', type: 'CONCEALED', value: item.value }],
        });
        const segments = new URL(url).pathname.split('/').filter(Boolean);
        const itemId = segments.length > 4 ? decodeURIComponent(segments[4]) : null;
        if (method === 'GET' && itemId === null) {
          return respond(
            200,
            [...connectItems.values()].map((item) => ({
              id: item.id,
              title: item.title,
              vault: { id: item.vaultId },
            })),
          );
        }
        if (method === 'GET' && itemId !== null) {
          const item = connectItems.get(itemId);
          return item ? respond(200, detailsOf(item)) : respond(404);
        }
        if (method === 'POST') {
          connectPostCount += 1;
          const body = JSON.parse(init?.body ?? '{}') as {
            title: string;
            vault: { id: string };
            fields: Array<{ value: string }>;
          };
          const item = {
            id: `uuid-${body.title}-${++connectCreateSeq}`,
            vaultId: body.vault.id,
            title: body.title,
            value: body.fields[0].value,
          };
          connectItems.set(item.id, item);
          if (dropNextConnectPost) {
            dropNextConnectPost = false;
            throw new TypeError('network error: response lost after commit');
          }
          return respond(200, detailsOf(item));
        }
        if (method === 'PUT' && itemId !== null) {
          const existing = connectItems.get(itemId);
          if (!existing) {
            return respond(404);
          }
          const body = JSON.parse(init?.body ?? '{}') as {
            fields: Array<{ value: string }>;
          };
          existing.value = body.fields[0].value;
          return respond(200, detailsOf(existing));
        }
        if (method === 'DELETE' && itemId !== null) {
          connectItems.delete(itemId);
          return respond(204);
        }
        return respond(400);
      }) as unknown as typeof fetch;
      const connectStore = new OnePasswordSecretStore({
        vaultId: VAULT_ID,
        connectToken: TOKEN_SENTINEL,
        connectUrl: CONNECT_URL,
        fetchFn: connectFetch,
        sleep: async () => {},
      });
      expect(await connectStore.has('cred_connect')).toBe(false);
      expect(await connectStore.get('cred_connect')).toBeNull();
      await connectStore.set('cred_connect', CARD_SECRET);
      expect(await connectStore.has('cred_connect')).toBe(true);
      expect(await connectStore.get('cred_connect')).toBe(CARD_SECRET);
      await connectStore.set('cred_connect', 'rotated-connect-value');
      expect(await connectStore.get('cred_connect')).toBe('rotated-connect-value');
      await connectStore.delete('cred_connect');
      expect(await connectStore.has('cred_connect')).toBe(false);
      expect(connectRequests.length).toBeGreaterThan(0);
      expect(
        connectRequests.every((r) => r.auth === `Bearer ${TOKEN_SENTINEL}`),
      ).toBe(true);
      expect(
        connectRequests.every((r) =>
          r.url.startsWith(`${CONNECT_URL}/v1/vaults/${VAULT_ID}/items`),
        ),
      ).toBe(true);
      expect(
        connectRequests.some((r) => r.url.endsWith('/items/cred_connect')),
      ).toBe(false);
      expect(
        connectRequests.some((r) => r.url.includes('/items/uuid-cred_connect-')),
      ).toBe(true);
      const firstList = connectRequests.findIndex(
        (r) => r.method === 'GET' && r.url.endsWith(`/vaults/${VAULT_ID}/items`),
      );
      const firstDetails = connectRequests.findIndex(
        (r) => r.method === 'GET' && r.url.includes('/items/uuid-'),
      );
      expect(firstList).toBeGreaterThanOrEqual(0);
      expect(firstDetails).toBeGreaterThan(firstList);

      // Ambiguous create through the real Connect client: the POST
      // commits but its response is lost. Reconciliation must adopt the
      // committed item instead of POSTing a duplicate.
      dropNextConnectPost = true;
      const postsBeforeAmbiguous = connectPostCount;
      await connectStore.set('cred_connect_ambiguous', CARD_SECRET);
      expect(connectPostCount - postsBeforeAmbiguous).toBe(1);
      expect(
        [...connectItems.values()].filter(
          (item) => item.title === 'cred_connect_ambiguous',
        ),
      ).toHaveLength(1);
      expect(await connectStore.get('cred_connect_ambiguous')).toBe(CARD_SECRET);
      await connectStore.delete('cred_connect_ambiguous');
      expect(await connectStore.has('cred_connect_ambiguous')).toBe(false);
      expect(
        [...connectItems.values()].filter(
          (item) => item.title === 'cred_connect_ambiguous',
        ),
      ).toHaveLength(0);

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
      // No provider-returned field is echoed into the error either.
      expect(mismatch.message).not.toContain(OTHER_VAULT_ID);
      expect(mismatch.message).not.toContain('cred_foreign');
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
        [...mock.items.values()].some((item) => item.title === 'cred_op_new'),
      ).toBe(false);

      // Diagnostics boundary: metadata listings and the /readyz readiness
      // representation carry neither sentinel — configured or not.
      const opDiagnostics = JSON.stringify(await opManager.list());
      expect(opDiagnostics).not.toContain(TOKEN_SENTINEL);
      expect(opDiagnostics).not.toContain(CARD_SECRET);
      const readyDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'agent-deck-not1285-'),
      );
      try {
        const readyResult = await assessReadiness({
          env: { ...process.env },
          dataPath: readyDir,
          sqliteProbe: () => {},
        });
        expect(readyResult).toEqual({ ready: true });
        expect(JSON.stringify(readyResult)).not.toContain(TOKEN_SENTINEL);
        expect(JSON.stringify(readyResult)).not.toContain(CARD_SECRET);
        // Selector normalization is shared by construction and readiness:
        // a whitespace-padded `onepassword` must select the Connect store
        // in both, never report ready over the encrypted-file fallback.
        process.env.AGENT_DECK_SECRET_STORE = ' onepassword ';
        expect(createSecretStore()).toBeInstanceOf(OnePasswordSecretStore);
        const paddedResult = await assessReadiness({
          env: { ...process.env },
          dataPath: readyDir,
          sqliteProbe: () => {},
        });
        expect(paddedResult).toEqual({ ready: true });
        process.env.AGENT_DECK_SECRET_STORE = 'onepassword';
        const missingResult = await assessReadiness({
          env: {
            ...process.env,
            [ONEPASSWORD_CONNECT_TOKEN_ENV_VAR]: undefined,
          },
          dataPath: readyDir,
          sqliteProbe: () => {},
        });
        expect(missingResult).toEqual({
          ready: false,
          reason: 'onepassword_config_missing',
        });
        expect(JSON.stringify(missingResult)).not.toContain(TOKEN_SENTINEL);
        expect(JSON.stringify(missingResult)).not.toContain(CARD_SECRET);
      } finally {
        fs.rmSync(readyDir, { recursive: true, force: true });
      }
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
        finalWorkerEnv[ONEPASSWORD_CONNECT_TOKEN_ENV_VAR],
      ).toBeUndefined();
      expect(Object.values(finalWorkerEnv)).not.toContain(TOKEN_SENTINEL);
      expect(Object.values(finalWorkerEnv)).not.toContain(CARD_SECRET);
      expect(JSON.stringify(finalWorkerEnv)).not.toContain(TOKEN_SENTINEL);
      expect(JSON.stringify(finalWorkerEnv)).not.toContain(CARD_SECRET);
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

  // NOT-1484 scenario 1: SDK (service-account) mode round-trips
  // get/set/has/delete against an SDK double in exactly one vault.
  it('NOT-1484: SDK store round-trips in one pinned vault and rejects foreign items with zero foreign-vault calls', async () => {
    const TOKEN_SENTINEL = 'ops_sdk_sentinel_token_not_real';
    const CARD_SECRET = 'sk-sdk-card-sentinel-not-real';
    const FOREIGN_SECRET = 'foreign-sdk-secret-sentinel';
    const VAULT_ID = 'vault-dedicated-agent-deck';
    const OTHER_VAULT_ID = 'vault-someone-else';

    type SdkField = { id: string; title: string; fieldType: string; value: string };
    type SdkItem = { id: string; vaultId: string; title: string; fields: SdkField[] };
    class FakeSdkItems {
      readonly items = new Map<string, SdkItem>();
      readonly vaultIdsSeen: string[] = [];
      calls = 0;
      foreignItem: SdkItem | null = null;
      private seq = 0;
      private gate(vaultId: string): void {
        this.calls += 1;
        this.vaultIdsSeen.push(vaultId);
      }
      private clone(item: SdkItem): SdkItem {
        return { ...item, fields: item.fields.map((f) => ({ ...f })) };
      }
      async list(vaultId: string): Promise<Array<{ id: string; title: string; vaultId: string }>> {
        this.gate(vaultId);
        if (this.foreignItem) {
          return [{ id: this.foreignItem.id, title: this.foreignItem.title, vaultId: this.foreignItem.vaultId }];
        }
        return [...this.items.values()]
          .filter((i) => i.vaultId === vaultId)
          .map((i) => ({ id: i.id, title: i.title, vaultId: i.vaultId }));
      }
      async get(vaultId: string, itemId: string): Promise<SdkItem> {
        this.gate(vaultId);
        if (this.foreignItem && this.foreignItem.id === itemId) return this.clone(this.foreignItem);
        const item = this.items.get(itemId);
        if (!item || item.vaultId !== vaultId) throw new Error('item not found');
        return this.clone(item);
      }
      async create(params: { vaultId: string; title: string; fields?: SdkField[] }): Promise<SdkItem> {
        this.gate(params.vaultId);
        const item: SdkItem = {
          id: `sdk-item-${params.title}-${++this.seq}`,
          vaultId: params.vaultId,
          title: params.title,
          fields: (params.fields ?? []).map((f) => ({ ...f })),
        };
        this.items.set(item.id, item);
        return this.clone(item);
      }
      async put(item: SdkItem): Promise<SdkItem> {
        this.gate(item.vaultId);
        const stored = this.clone(item);
        this.items.set(stored.id, stored);
        return this.clone(stored);
      }
      async delete(vaultId: string, itemId: string): Promise<void> {
        this.gate(vaultId);
        this.items.delete(itemId);
      }
    }
    const fakeItems = new FakeSdkItems();
    const fakeSdk: OnePasswordSdkClientLike = { items: fakeItems as never };
    const store = new OnePasswordSecretStore({
      mode: 'sdk',
      vaultId: VAULT_ID,
      serviceAccountToken: TOKEN_SENTINEL,
      sdkClient: fakeSdk,
      sleep: async () => {},
    });

    expect(await store.has('cred_sdk')).toBe(false);
    expect(await store.get('cred_sdk')).toBeNull();
    await store.set('cred_sdk', CARD_SECRET);
    expect(await store.has('cred_sdk')).toBe(true);
    expect(await store.get('cred_sdk')).toBe(CARD_SECRET);
    await store.set('cred_sdk', 'rotated-sdk-value');
    expect(await store.get('cred_sdk')).toBe('rotated-sdk-value');
    await store.delete('cred_sdk');
    expect(await store.has('cred_sdk')).toBe(false);
    expect(await store.get('cred_sdk')).toBeNull();
    await store.delete('cred_sdk');

    fakeItems.foreignItem = {
      id: 'sdk-item-foreign',
      vaultId: OTHER_VAULT_ID,
      title: 'cred_sdk_foreign',
      fields: [{ id: 'value', title: 'value', fieldType: 'Concealed', value: FOREIGN_SECRET }],
    };
    const mismatch = await store.get('cred_sdk_foreign').then(
      () => new Error('expected rejection'),
      (e: unknown) => e as Error,
    );
    expect(mismatch).toBeInstanceOf(OnePasswordVaultMismatchError);
    expect(mismatch.message).not.toContain(FOREIGN_SECRET);
    expect(mismatch.message).not.toContain(TOKEN_SENTINEL);
    expect(mismatch.message).not.toContain(OTHER_VAULT_ID);

    expect(fakeItems.vaultIdsSeen.length).toBeGreaterThan(0);
    expect(fakeItems.vaultIdsSeen.every((v) => v === VAULT_ID)).toBe(true);
    expect(fakeItems.vaultIdsSeen).not.toContain(OTHER_VAULT_ID);
  });

  // NOT-1484 scenario 2: missing token/vault fails readiness; auth stops
  // immediately, throttling stops after two retries, no local fallback;
  // the service-account token never reaches workers or diagnostics.
  it('NOT-1484: SDK readiness, bounded retries and token boundary', async () => {
    const TOKEN_SENTINEL = 'ops_sdk_sentinel_token_not_real';
    const CARD_SECRET = 'sk-sdk-card-sentinel-not-real';
    const VAULT_ID = 'vault-dedicated-agent-deck';
    const envKeys = [
      ONEPASSWORD_SERVICE_ACCOUNT_TOKEN_ENV_VAR,
      ONEPASSWORD_VAULT_ID_ENV_VAR,
      'AGENT_DECK_SECRET_STORE',
    ] as const;
    const savedEnv = new Map(envKeys.map((k) => [k, process.env[k]]));
    const readyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-not1484-'));
    let db2: DatabaseManager | undefined;
    try {
      process.env.AGENT_DECK_SECRET_STORE = ONEPASSWORD_SDK_SECRET_STORE_NAME;
      process.env[ONEPASSWORD_VAULT_ID_ENV_VAR] = VAULT_ID;
      delete process.env[ONEPASSWORD_SERVICE_ACCOUNT_TOKEN_ENV_VAR];
      expect(await assessReadiness({ env: { ...process.env }, dataPath: readyDir, sqliteProbe: () => {} })).toEqual({
        ready: false,
        reason: 'onepassword_config_missing',
      });
      const missingToken = (() => {
        try { createSecretStore(); return new Error('expected throw'); } catch (e) { return e as Error; }
      })();
      expect(missingToken).toBeInstanceOf(OnePasswordConfigError);
      expect(missingToken.message).toContain(ONEPASSWORD_SERVICE_ACCOUNT_TOKEN_ENV_VAR);

      process.env[ONEPASSWORD_SERVICE_ACCOUNT_TOKEN_ENV_VAR] = TOKEN_SENTINEL;
      delete process.env[ONEPASSWORD_VAULT_ID_ENV_VAR];
      expect(await assessReadiness({ env: { ...process.env }, dataPath: readyDir, sqliteProbe: () => {} })).toEqual({
        ready: false,
        reason: 'onepassword_config_missing',
      });

      process.env[ONEPASSWORD_VAULT_ID_ENV_VAR] = VAULT_ID;
      expect(await assessReadiness({ env: { ...process.env }, dataPath: readyDir, sqliteProbe: () => {} })).toEqual({ ready: true });
      expect(createSecretStore()).toBeInstanceOf(OnePasswordSecretStore);

      expect(DAEMON_ONLY_SECRET_ENV_VARS).toContain(ONEPASSWORD_SERVICE_ACCOUNT_TOKEN_ENV_VAR);
      const worker = workerEnv(process.env);
      expect(worker[ONEPASSWORD_SERVICE_ACCOUNT_TOKEN_ENV_VAR]).toBeUndefined();
      expect(JSON.stringify(worker)).not.toContain(TOKEN_SENTINEL);

      // Auth stops immediately; throttling stops after two retries.
      let calls = 0;
      let failMode: 'auth' | 'throttle' | 'none' = 'none';
      const gate = () => {
        calls += 1;
        if (failMode === 'auth') {
          const e = new Error('unauthorized (401)');
          e.name = 'AuthExpiredError';
          throw e;
        }
        if (failMode === 'throttle') {
          const e = new Error('rate limit exceeded (429)');
          e.name = 'RateLimitExceededError';
          throw e;
        }
      };
      const items = new Map<string, { id: string; vaultId: string; title: string; fields: Array<{ id: string; title: string; fieldType: string; value: string }> }>();
      const fakeSdk: OnePasswordSdkClientLike = {
        items: {
          list: async (vaultId: string) => { gate(); return [...items.values()].filter((i) => i.vaultId === vaultId).map((i) => ({ id: i.id, title: i.title, vaultId: i.vaultId })); },
          get: async (_v: string, id: string) => { gate(); const item = items.get(id); if (!item) throw new Error('item not found'); return item; },
          create: async (params: { vaultId: string; title: string; fields?: Array<{ id: string; title: string; fieldType: string; value: string }> }) => {
            gate();
            const item = { id: `sdk-${params.title}`, vaultId: params.vaultId, title: params.title, fields: params.fields ?? [] };
            items.set(item.id, item);
            return item;
          },
          put: async (item: { id: string; vaultId: string; title: string; fields: Array<{ id: string; title: string; fieldType: string; value: string }> }) => { gate(); items.set(item.id, item); return item; },
          delete: async (_v: string, id: string) => { gate(); items.delete(id); },
        } as never,
      };
      const store = new OnePasswordSecretStore({
        mode: 'sdk',
        vaultId: VAULT_ID,
        serviceAccountToken: TOKEN_SENTINEL,
        sdkClient: fakeSdk,
        sleep: async () => {},
      });

      failMode = 'auth';
      calls = 0;
      await expect(store.get('cred_sdk')).rejects.toBeInstanceOf(OnePasswordAuthError);
      expect(calls).toBe(1);

      failMode = 'throttle';
      calls = 0;
      await expect(store.get('cred_sdk')).rejects.toBeInstanceOf(OnePasswordThrottledError);
      expect(calls).toBe(3);

      // No local fallback through CredentialManager on throttled rotate.
      failMode = 'none';
      db2 = new DatabaseManager(':memory:');
      const sdkManager = new CredentialManager(db2, store, new NoopYamlSync());
      await sdkManager.create({
        id: 'cred_sdk_op',
        label: 'SDK API',
        scheme: 'bearer',
        envName: 'SDK_API_KEY',
        value: CARD_SECRET,
        tags: [],
      });
      failMode = 'throttle';
      await expect(sdkManager.rotate('cred_sdk_op', { value: 'should-not-land-sdk' })).rejects.toBeInstanceOf(OnePasswordThrottledError);
      failMode = 'none';
      expect(await sdkManager.resolveEnvMap(['cred_sdk_op'])).toEqual({ SDK_API_KEY: CARD_SECRET });
      expect(JSON.stringify(await sdkManager.list())).not.toContain(TOKEN_SENTINEL);
      expect(JSON.stringify(await sdkManager.list())).not.toContain(CARD_SECRET);

      // NOT-1531: rendered client-facing surfaces carry the credential
      // reference, never either literal; the card value appears only in
      // authorized runtime delivery (resolveEnvMap above,
      // resolveHttpHeaders below), and the backend token nowhere.
      const CREDENTIAL_REFERENCE = 'cred_sdk_op';
      expect(TOKEN_SENTINEL).not.toBe(CARD_SECRET);
      // Walk the rendered value and name the first field (dotted path)
      // holding a sentinel. The reported field is detected by walking the
      // object's keys — never caller-supplied — and the message itself
      // carries no sentinel (field-only).
      const findSentinelLeakField = (
        value: unknown,
        path = '',
      ): string | undefined => {
        if (typeof value === 'string') {
          return value.includes(TOKEN_SENTINEL) || value.includes(CARD_SECRET)
            ? path || '(root)'
            : undefined;
        }
        if (Array.isArray(value)) {
          for (let index = 0; index < value.length; index += 1) {
            const found = findSentinelLeakField(
              value[index],
              path ? `${path}[${index}]` : `[${index}]`,
            );
            if (found !== undefined) return found;
          }
          return undefined;
        }
        if (value !== null && typeof value === 'object') {
          for (const [key, entry] of Object.entries(
            value as Record<string, unknown>,
          )) {
            const found = findSentinelLeakField(
              entry,
              path ? `${path}.${key}` : key,
            );
            if (found !== undefined) return found;
          }
        }
        return undefined;
      };
      const assertNoSentinelLeak = (value: unknown): void => {
        const field = findSentinelLeakField(value);
        if (field !== undefined) {
          throw new Error(`secret leak detected in field "${field}"`);
        }
      };
      const captureLeakError = (value: unknown): Error | undefined => {
        try {
          assertNoSentinelLeak(value);
        } catch (error) {
          return error as Error;
        }
        return undefined;
      };
      const serviceFixture: Service = {
        id: 'svc-sdk-fixture',
        name: 'SDK Fixture MCP',
        type: 'mcp',
        url: 'https://mcp.example.invalid/mcp',
        health: 'healthy',
        cardColor: '#92E4DD',
        isConnected: true,
        registeredAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        credentialId: CREDENTIAL_REFERENCE,
        headers: { Authorization: `Bearer ${CARD_SECRET}`, 'X-Tenant': 'fixture' },
        localEnv: { SDK_API_KEY: CARD_SECRET },
        // Planted backend-token sentinel: proves renderers strip the token
        // from client-facing config even when a stored field carries it.
        oauthAccessToken: TOKEN_SENTINEL,
      };
      const renderLogLines: string[] = [];
      const captureRenderLog = (...args: unknown[]) => {
        renderLogLines.push(args.map((arg) => String(arg)).join(' '));
      };
      const renderSpies = [
        vi.spyOn(console, 'log').mockImplementation(captureRenderLog),
        vi.spyOn(console, 'warn').mockImplementation(captureRenderLog),
        vi.spyOn(console, 'error').mockImplementation(captureRenderLog),
      ];
      try {
        // Worker configuration (actual renderer): backend token absent,
        // neither literal serialized.
        const renderedWorkerEnv = workerEnv(process.env);
        expect(
          renderedWorkerEnv[ONEPASSWORD_SERVICE_ACCOUNT_TOKEN_ENV_VAR],
        ).toBeUndefined();
        assertNoSentinelLeak(renderedWorkerEnv);

        // MCP client configuration for the credential reference (actual
        // agent-client renderer + git-store serialization): the reference
        // survives, both literals are stripped.
        const sanitizedService = sanitizeServiceForAgent(serviceFixture);
        expect(sanitizedService.credentialId).toBe(CREDENTIAL_REFERENCE);
        const sanitizedSerialized = JSON.stringify(sanitizedService);
        expect(sanitizedSerialized).toContain(CREDENTIAL_REFERENCE);
        assertNoSentinelLeak(sanitizedService);
        const storeSerialized = serializeService(storeServiceFromDb(serviceFixture));
        expect(storeSerialized).toContain(CREDENTIAL_REFERENCE);
        assertNoSentinelLeak(JSON.parse(storeSerialized) as unknown);

        // Note: buildAgentDeckEntry/mergeMcpServerConfig receive only
        // client, host/port and workspaceRoot — no credential reference or
        // sentinel flows into them, so a leak assertion there cannot fail.
        // The meaningful MCP client-config surface is
        // sanitizeServiceForAgent above.

        // Diagnostics and everything logged while rendering: clean. The
        // renderers under test are pure and do not log today, so the
        // console capture is only a guard against future logging (limited
        // signal), not proof the renderers log safely.
        assertNoSentinelLeak(await sdkManager.list());
        assertNoSentinelLeak({ logs: renderLogLines.join('\n') });

        // Authorized runtime delivery is the one place the card value
        // legitimately appears — in memory, addressed by reference — and
        // the backend token still appears nowhere.
        const deliveredHeaders =
          await sdkManager.resolveHttpHeaders(CREDENTIAL_REFERENCE);
        expect(deliveredHeaders).toEqual({
          Authorization: `Bearer ${CARD_SECRET}`,
        });
        expect(JSON.stringify(deliveredHeaders)).not.toContain(TOKEN_SENTINEL);

        // Negative controls: corrupt distinct fields and require the
        // check to fail naming the detected field only (no sentinel in
        // the message). The second/third controls prove the walker —
        // not a caller-supplied label — locates the offending field.
        const corruptedReference = sanitizeServiceForAgent({
          ...serviceFixture,
          credentialId: CARD_SECRET,
        });
        const referenceLeakError = captureLeakError(corruptedReference);
        expect(referenceLeakError?.message).toBe(
          'secret leak detected in field "credentialId"',
        );
        expect(referenceLeakError?.message).not.toContain(CARD_SECRET);
        expect(referenceLeakError?.message).not.toContain(TOKEN_SENTINEL);

        const corruptedName = sanitizeServiceForAgent({
          ...serviceFixture,
          name: CARD_SECRET,
        });
        expect(corruptedName.credentialId).toBe(CREDENTIAL_REFERENCE);
        const nameLeakError = captureLeakError(corruptedName);
        expect(nameLeakError?.message).toBe(
          'secret leak detected in field "name"',
        );
        expect(nameLeakError?.message).not.toContain(CARD_SECRET);
        expect(nameLeakError?.message).not.toContain(TOKEN_SENTINEL);

        const nestedLeakError = captureLeakError({
          headers: { Authorization: `Bearer ${CARD_SECRET}` },
        });
        expect(nestedLeakError?.message).toBe(
          'secret leak detected in field "headers.Authorization"',
        );
        expect(nestedLeakError?.message).not.toContain(CARD_SECRET);
        expect(nestedLeakError?.message).not.toContain(TOKEN_SENTINEL);
      } finally {
        for (const spy of renderSpies) {
          spy.mockRestore();
        }
      }
    } finally {
      db2?.close();
      fs.rmSync(readyDir, { recursive: true, force: true });
      for (const key of envKeys) {
        const saved = savedEnv.get(key);
        if (saved === undefined) delete process.env[key];
        else process.env[key] = saved;
      }
    }
  });
});
