import type { SecretStore } from './secret-store';
import { getAgentDeckVersion } from '../lib/version';

/**
 * NOT-1285: dedicated-vault 1Password secret store.
 *
 * Opt-in only (`AGENT_DECK_SECRET_STORE=onepassword`). The default remains
 * the local encrypted file store (`AGENT_DECK_VAULT_KEY`) or macOS Keychain:
 * selecting this store never happens implicitly, and switching to it never
 * copies existing local secrets into 1Password (no implicit migration).
 *
 * Configuration (VPS-only; never commit these values): this store speaks
 * the 1Password **Connect** REST contract against an operator-deployed
 * Connect server — it does not send a service-account token to
 * `https://api.1password.com` (service-account access uses the separate
 * `@1password/sdk`; Connect uses its own server and API token):
 * - `AGENT_DECK_ONEPASSWORD_CONNECT_URL` (required) — base URL of the
 *   self-deployed 1Password Connect server (no default).
 * - `AGENT_DECK_ONEPASSWORD_CONNECT_TOKEN` (required) — a Connect API
 *   token issued by that server, scoped to the single dedicated vault
 *   below. The token lives only in the VPS/host environment; it is
 *   stripped from every worker child env (see `agent-run/worker-env.ts`).
 * - `AGENT_DECK_ONEPASSWORD_VAULT_ID` — the one vault ID this process may
 *   use. Items returned for any other vault are rejected fail-closed.
 *
 * Required Connect permissions: create/read/update/delete items in the
 * dedicated vault only. Do not grant access to any other vault. Title
 * lookup lists the vault's items and then fetches the matched item by
 * UUID — the item-details route only ever receives a UUID, never a title.
 *
 * Failure behavior: fail closed with no plaintext or local fallback, and
 * existing stores are left untouched. Throttling (429) and transient
 * provider/network failures are retried at most 2 times after the first
 * attempt (3 attempts total) with backoff, then surfaced as
 * {@link OnePasswordThrottledError} / {@link OnePasswordProviderError}.
 * A create whose response was lost after the provider committed it is
 * reconciled by title lookup before any retry, so a retry never POSTs a
 * second item for the same title (titles are not an idempotency key).
 * Missing or invalid credentials (401/403, or absent env) surface
 * immediately as {@link OnePasswordAuthError} /
 * {@link OnePasswordConfigError}. Error messages never echo the token, a
 * secret value, or a provider response body.
 *
 * Rollback: unset `AGENT_DECK_SECRET_STORE=onepassword` (and the
 * `AGENT_DECK_ONEPASSWORD_*` variables) and restart; the local encrypted
 * file / Keychain default applies again. Secrets written to 1Password are
 * not migrated back automatically — re-enter or rotate them through the
 * normal credential APIs after rolling back.
 *
 * Operator guide: `docs/ONEPASSWORD_VAULT.md`.
 *
 * NOT-1484 service-account mode (`AGENT_DECK_SECRET_STORE=onepassword-sdk`):
 * the same pinned-vault store and bounded retry/error handling, backed by
 * `@1password/sdk` (`OnePasswordSdkVaultClient` below) authenticated with
 * `AGENT_DECK_ONEPASSWORD_SERVICE_ACCOUNT_TOKEN` scoped to the single
 * dedicated vault in `AGENT_DECK_ONEPASSWORD_VAULT_ID`. No Connect server
 * or Connect URL is involved. The token is backend-only: it is stripped
 * from worker envs and never echoed into errors or diagnostics.
 */

export const ONEPASSWORD_SECRET_STORE_NAME = 'onepassword';
/**
 * NOT-1484: explicit service-account selection (`AGENT_DECK_SECRET_STORE=
 * onepassword-sdk`). Uses `@1password/sdk` with a scoped service-account
 * token against the same single pinned vault — no Connect deployment and
 * no Connect URL. The Connect selector above keeps its existing behavior.
 */
export const ONEPASSWORD_SDK_SECRET_STORE_NAME = 'onepassword-sdk';
export const ONEPASSWORD_CONNECT_TOKEN_ENV_VAR =
  'AGENT_DECK_ONEPASSWORD_CONNECT_TOKEN';
export const ONEPASSWORD_SERVICE_ACCOUNT_TOKEN_ENV_VAR =
  'AGENT_DECK_ONEPASSWORD_SERVICE_ACCOUNT_TOKEN';
export const ONEPASSWORD_VAULT_ID_ENV_VAR = 'AGENT_DECK_ONEPASSWORD_VAULT_ID';
export const ONEPASSWORD_CONNECT_URL_ENV_VAR = 'AGENT_DECK_ONEPASSWORD_CONNECT_URL';

/** Retries after the first attempt, so one operation tries at most 3 times. */
export const ONEPASSWORD_MAX_RETRIES = 2;

const DEFAULT_BASE_DELAY_MS = 200;
const MAX_RETRY_AFTER_MS = 60_000;

/** Operator config is missing or malformed — names the env var, never its value. */
export class OnePasswordConfigError extends Error {
  readonly problem: 'missing' | 'invalid';

  constructor(message: string, problem: 'missing' | 'invalid' = 'missing') {
    super(message);
    this.name = 'OnePasswordConfigError';
    this.problem = problem;
  }
}

/** The provider returned an item that belongs to a different vault. */
export class OnePasswordVaultMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OnePasswordVaultMismatchError';
  }
}

/** Missing/invalid provider credentials (HTTP 401/403). Never retried. */
export class OnePasswordAuthError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`1Password credentials were rejected (status ${status}). Check the configured 1Password credential (Connect token or service-account token) for the dedicated vault.`);
    this.name = 'OnePasswordAuthError';
    this.status = status;
  }
}

/** Provider request failed; `retryable` marks throttling/transient failures. */
export class OnePasswordProviderError extends Error {
  readonly status?: number;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;

  constructor(
    message: string,
    options: { status?: number; retryable?: boolean; retryAfterMs?: number } = {},
  ) {
    super(message);
    this.name = 'OnePasswordProviderError';
    this.status = options.status;
    this.retryable = options.retryable ?? false;
    this.retryAfterMs = options.retryAfterMs;
  }
}

/** Still throttled after the bounded retries were exhausted. */
export class OnePasswordThrottledError extends OnePasswordProviderError {
  constructor(attempts: number) {
    super(
      `1Password throttled the request (status 429) after ${attempts} attempts. ` +
        'The secret operation was not completed and no local fallback was written.',
      { status: 429, retryable: true },
    );
    this.name = 'OnePasswordThrottledError';
  }
}

export type OnePasswordVaultItem = {
  id: string;
  vaultId: string;
  title: string;
  value: string | null;
};

/**
 * The provider operations the store needs, scoped to one vault per call.
 * The default implementation talks to a self-deployed 1Password Connect
 * server over REST; tests inject a double — no live service is ever
 * required here.
 */
export interface OnePasswordVaultClient {
  getItemByTitle(vaultId: string, title: string): Promise<OnePasswordVaultItem | null>;
  createItem(vaultId: string, title: string, value: string): Promise<OnePasswordVaultItem>;
  updateItem(
    vaultId: string,
    itemId: string,
    title: string,
    value: string,
  ): Promise<OnePasswordVaultItem>;
  deleteItem(vaultId: string, itemId: string): Promise<void>;
}

export type OnePasswordConfig = {
  connectToken: string;
  vaultId: string;
  connectUrl: string;
};

function parseConnectUrl(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) {
    throw new OnePasswordConfigError(
      `${ONEPASSWORD_CONNECT_URL_ENV_VAR} is not set. Deploy a 1Password ` +
        'Connect server for the dedicated vault and supply its base URL ' +
        'through the host environment — there is no hosted default.',
      'missing',
    );
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new OnePasswordConfigError(
      `${ONEPASSWORD_CONNECT_URL_ENV_VAR} must be a valid http(s) URL.`,
      'invalid',
    );
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new OnePasswordConfigError(
      `${ONEPASSWORD_CONNECT_URL_ENV_VAR} must be a valid http(s) URL.`,
      'invalid',
    );
  }
  return trimmed.replace(/\/+$/, '');
}

/**
 * Read the opt-in 1Password configuration from the environment. Throws
 * {@link OnePasswordConfigError} naming the missing/malformed variable —
 * never echoing any provided value.
 */
export function readOnePasswordConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): OnePasswordConfig {
  const connectToken = env[ONEPASSWORD_CONNECT_TOKEN_ENV_VAR]?.trim();
  if (!connectToken) {
    throw new OnePasswordConfigError(
      `${ONEPASSWORD_CONNECT_TOKEN_ENV_VAR} is not set. Issue a Connect API ` +
        'token from your self-deployed 1Password Connect server, scoped to ' +
        'the dedicated vault, and supply it through the host environment — ' +
        'never commit it.',
      'missing',
    );
  }
  const vaultId = env[ONEPASSWORD_VAULT_ID_ENV_VAR]?.trim();
  if (!vaultId) {
    throw new OnePasswordConfigError(
      `${ONEPASSWORD_VAULT_ID_ENV_VAR} is not set. Pin the single dedicated vault ` +
        'ID the Connect token may use; items from any other vault are rejected.',
      'missing',
    );
  }
  return {
    connectToken,
    vaultId,
    connectUrl: parseConnectUrl(env[ONEPASSWORD_CONNECT_URL_ENV_VAR]),
  };
}

export type OnePasswordSdkConfig = {
  serviceAccountToken: string;
  vaultId: string;
};

/**
 * Read the opt-in SDK (service-account) configuration from the
 * environment. Throws {@link OnePasswordConfigError} naming the
 * missing variable — never echoing any provided value. No Connect URL
 * or Connect token is consulted in this mode.
 */
export function readOnePasswordSdkConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): OnePasswordSdkConfig {
  const serviceAccountToken =
    env[ONEPASSWORD_SERVICE_ACCOUNT_TOKEN_ENV_VAR]?.trim();
  if (!serviceAccountToken) {
    throw new OnePasswordConfigError(
      `${ONEPASSWORD_SERVICE_ACCOUNT_TOKEN_ENV_VAR} is not set. Create a ` +
        '1Password service account scoped to the single dedicated vault, ' +
        'supply its token through the host environment — never commit it.',
      'missing',
    );
  }
  const vaultId = env[ONEPASSWORD_VAULT_ID_ENV_VAR]?.trim();
  if (!vaultId) {
    throw new OnePasswordConfigError(
      `${ONEPASSWORD_VAULT_ID_ENV_VAR} is not set. Pin the single dedicated vault ` +
        'ID the service account may use; items from any other vault are rejected.',
      'missing',
    );
  }
  return { serviceAccountToken, vaultId };
}

/** Minimal structural shape of the `@1password/sdk` item field we use. */
export type OnePasswordSdkItemFieldLike = {
  id?: string;
  title?: string;
  label?: string;
  fieldType?: string;
  type?: string;
  value?: string;
};

/** Minimal structural shape of an `@1password/sdk` item. */
export type OnePasswordSdkItemLike = {
  id: string;
  vaultId: string;
  title: string;
  fields?: OnePasswordSdkItemFieldLike[];
  [key: string]: unknown;
};

export type OnePasswordSdkItemOverviewLike = {
  id: string;
  title: string;
  vaultId: string;
  [key: string]: unknown;
};

/**
 * The subset of the `@1password/sdk` `Client['items']` API this store
 * needs. Structurally compatible with the real SDK client; tests inject
 * a double with this shape and no live service is ever required.
 */
export interface OnePasswordSdkItemsApiLike {
  list(vaultId: string, ...filters: unknown[]): Promise<OnePasswordSdkItemOverviewLike[]>;
  get(vaultId: string, itemId: string): Promise<OnePasswordSdkItemLike>;
  create(params: {
    vaultId: string;
    title: string;
    category?: string;
    fields?: OnePasswordSdkItemFieldLike[];
    [key: string]: unknown;
  }): Promise<OnePasswordSdkItemLike>;
  put(item: OnePasswordSdkItemLike): Promise<OnePasswordSdkItemLike>;
  delete(vaultId: string, itemId: string): Promise<void>;
}

export interface OnePasswordSdkClientLike {
  items: OnePasswordSdkItemsApiLike;
}

export type OnePasswordSdkClientFactory = (
  serviceAccountToken: string,
) => Promise<OnePasswordSdkClientLike>;

function parseSdkItem(raw: OnePasswordSdkItemLike): OnePasswordVaultItem {
  const field = Array.isArray(raw.fields)
    ? raw.fields.find(
        (f) => f?.title === 'value' || f?.label === 'value' || f?.id === 'value',
      )
    : undefined;
  return {
    id: typeof raw.id === 'string' ? raw.id : '',
    vaultId: typeof raw.vaultId === 'string' ? raw.vaultId : '',
    title: typeof raw.title === 'string' ? raw.title : '',
    value: typeof field?.value === 'string' ? field.value : null,
  };
}

/**
 * Map an SDK failure onto the store's bounded provider errors by
 * category only. The original message is never propagated: SDK errors
 * are matched on name/keyword and re-thrown as fixed strings so no
 * token, secret value, or provider payload can reach logs.
 */
function mapSdkError(error: unknown): OnePasswordProviderError {
  if (error instanceof OnePasswordProviderError) {
    return error;
  }
  const name = error instanceof Error ? error.name : '';
  const text = `${name} ${error instanceof Error ? error.message : String(error)}`
    .toLowerCase()
    .slice(0, 500);
  if (
    name === 'RateLimitExceededError' ||
    /rate.?limit|throttl|429|too many requests/.test(text)
  ) {
    return new OnePasswordProviderError(
      '1Password provider request failed (status 429).',
      { status: 429, retryable: true },
    );
  }
  if (
    name === 'AuthExpiredError' ||
    /unauthor|401|403|forbidden|permission|access denied|invalid token|authentication failed/.test(text)
  ) {
    return new OnePasswordProviderError(
      '1Password provider request failed (status 401).',
      { status: 401, retryable: false },
    );
  }
  if (/not found|404/.test(text)) {
    return new OnePasswordProviderError(
      '1Password provider request failed (status 404).',
      { status: 404, retryable: false },
    );
  }
  return new OnePasswordProviderError(
    '1Password provider request failed (network error).',
    { retryable: true },
  );
}

/**
 * Default SDK provider client (NOT-1484): `@1password/sdk` authenticated
 * with a scoped service-account token — no Connect server or URL. The
 * SDK client is created lazily on first use (memoized; a failed
 * creation is not memoized so a transient failure can retry through
 * the store's bounded retry loop), and every call is pinned to the
 * caller-supplied vault ID, which the store only ever sets to the one
 * configured vault.
 */
export class OnePasswordSdkVaultClient implements OnePasswordVaultClient {
  private readonly serviceAccountToken: string;
  private readonly injectedClient?: OnePasswordSdkClientLike;
  private readonly createClientFn?: OnePasswordSdkClientFactory;
  private clientPromise?: Promise<OnePasswordSdkClientLike>;

  constructor(options: {
    serviceAccountToken?: string;
    client?: OnePasswordSdkClientLike;
    createClientFn?: OnePasswordSdkClientFactory;
  }) {
    this.injectedClient = options.client;
    this.createClientFn = options.createClientFn;
    if (!options.client && !options.createClientFn) {
      const token = options.serviceAccountToken?.trim();
      if (!token) {
        throw new OnePasswordConfigError(
          `${ONEPASSWORD_SERVICE_ACCOUNT_TOKEN_ENV_VAR} is not set. Create a ` +
            '1Password service account scoped to the single dedicated vault, ' +
            'supply its token through the host environment — never commit it.',
          'missing',
        );
      }
      this.serviceAccountToken = token;
    } else {
      this.serviceAccountToken = options.serviceAccountToken?.trim() ?? '';
    }
  }

  private async sdk(): Promise<OnePasswordSdkClientLike> {
    if (this.injectedClient) {
      return this.injectedClient;
    }
    if (!this.clientPromise) {
      const created = (async (): Promise<OnePasswordSdkClientLike> => {
        try {
          if (this.createClientFn) {
            return await this.createClientFn(this.serviceAccountToken);
          }
          const sdk = (await import('@1password/sdk')) as unknown as {
            createClient: (config: {
              auth: string;
              integrationName: string;
              integrationVersion: string;
            }) => Promise<OnePasswordSdkClientLike>;
          };
          return await sdk.createClient({
            auth: this.serviceAccountToken,
            integrationName: 'Agent Deck',
            integrationVersion: getAgentDeckVersion(),
          });
        } catch (error) {
          if (error instanceof OnePasswordProviderError || error instanceof OnePasswordConfigError) {
            throw error;
          }
          const text = error instanceof Error ? error.message : String(error);
          if (/@1password\/sdk/.test(text) && /(not found|cannot find|failed to load)/i.test(text)) {
            throw new OnePasswordConfigError(
              'The @1password/sdk package is not available in this deployment. ' +
                'Reinstall Agent Deck or select the Connect or local store.',
              'invalid',
            );
          }
          throw mapSdkError(error);
        }
      })();
      this.clientPromise = created;
      created.catch(() => {
        if (this.clientPromise === created) {
          this.clientPromise = undefined;
        }
      });
    }
    return this.clientPromise;
  }

  private async call<T>(operation: (items: OnePasswordSdkItemsApiLike) => Promise<T>): Promise<T> {
    try {
      const client = await this.sdk();
      return await operation(client.items);
    } catch (error) {
      if (error instanceof OnePasswordProviderError || error instanceof OnePasswordConfigError) {
        throw error;
      }
      throw mapSdkError(error);
    }
  }

  async getItemByTitle(
    vaultId: string,
    title: string,
  ): Promise<OnePasswordVaultItem | null> {
    const overview = await this.call(async (items) => {
      const listed = await items.list(vaultId, {
        type: 'ByState',
        content: { active: true, archived: false },
      });
      return (Array.isArray(listed) ? listed : []).find(
        (entry) => entry?.title === title && typeof entry.id === 'string' && entry.id.trim() !== '',
      );
    });
    if (!overview) {
      return null;
    }
    try {
      const raw = await this.call((items) => items.get(vaultId, overview.id));
      return parseSdkItem(raw);
    } catch (error) {
      if (error instanceof OnePasswordProviderError && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  async createItem(
    vaultId: string,
    title: string,
    value: string,
  ): Promise<OnePasswordVaultItem> {
    const raw = await this.call((items) =>
      items.create({
        category: 'ApiCredentials',
        vaultId,
        title,
        fields: [{ id: 'value', title: 'value', fieldType: 'Concealed', value }],
      }),
    );
    return parseSdkItem(raw);
  }

  async updateItem(
    vaultId: string,
    itemId: string,
    title: string,
    value: string,
  ): Promise<OnePasswordVaultItem> {
    const raw = await this.call(async (items) => {
      const existing = await items.get(vaultId, itemId);
      const fields = Array.isArray(existing.fields) ? existing.fields : [];
      const valueField: OnePasswordSdkItemFieldLike = {
        id: 'value',
        title: 'value',
        fieldType: 'Concealed',
        value,
      };
      const nextFields = fields.some(
        (f) => f?.title === 'value' || f?.label === 'value' || f?.id === 'value',
      )
        ? fields.map((f) =>
            f?.title === 'value' || f?.label === 'value' || f?.id === 'value'
              ? { ...f, ...valueField }
              : f,
          )
        : [...fields, valueField];
      return items.put({ ...existing, vaultId, title, fields: nextFields });
    });
    return parseSdkItem(raw);
  }

  async deleteItem(vaultId: string, itemId: string): Promise<void> {
    await this.call((items) => items.delete(vaultId, itemId));
  }
}

type ConnectItemResponse = {
  id?: unknown;
  title?: unknown;
  vault?: { id?: unknown } | null;
  fields?: Array<{ label?: unknown; value?: unknown }> | null;
};

function parseConnectItem(raw: unknown): OnePasswordVaultItem {
  const item = (raw ?? {}) as ConnectItemResponse;
  const valueField = Array.isArray(item.fields)
    ? item.fields.find((field) => field?.label === 'value')
    : undefined;
  return {
    id: typeof item.id === 'string' ? item.id : '',
    vaultId: typeof item.vault?.id === 'string' ? item.vault.id : '',
    title: typeof item.title === 'string' ? item.title : '',
    value: typeof valueField?.value === 'string' ? valueField.value : null,
  };
}

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) {
    return undefined;
  }
  const seconds = Number(header.trim());
  if (!Number.isFinite(seconds) || seconds < 0) {
    return undefined;
  }
  return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
}

/**
 * Default provider client: 1Password Connect REST API
 * (`/v1/vaults/{vaultId}/items...`) on the operator-deployed Connect
 * server, authenticated with a Connect API token (not a service-account
 * token). Error responses are mapped by status only — bodies are never
 * read into errors, so a provider payload cannot leak a secret into logs.
 */
export class OnePasswordConnectClient implements OnePasswordVaultClient {
  private readonly token: string;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: {
    connectToken: string;
    connectUrl?: string;
    fetchFn?: typeof fetch;
  }) {
    if (!options.connectToken?.trim()) {
      throw new OnePasswordConfigError(
        `${ONEPASSWORD_CONNECT_TOKEN_ENV_VAR} is not set. Issue a Connect API ` +
          'token from your self-deployed 1Password Connect server, scoped to ' +
          'the dedicated vault, and supply it through the host environment — ' +
          'never commit it.',
        'missing',
      );
    }
    this.token = options.connectToken.trim();
    this.baseUrl = parseConnectUrl(options.connectUrl);
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private async request(
    path: string,
    init: { method: string; body?: unknown },
  ): Promise<unknown> {
    let response: Awaited<ReturnType<typeof fetch>>;
    try {
      response = await this.fetchFn(`${this.baseUrl}${path}`, {
        method: init.method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
    } catch {
      throw new OnePasswordProviderError(
        '1Password provider request failed (network error).',
        { retryable: true },
      );
    }
    if (!response.ok) {
      const status = response.status;
      throw new OnePasswordProviderError(
        `1Password provider request failed (status ${status}).`,
        {
          status,
          retryable: status === 429 || status >= 500,
          retryAfterMs:
            status === 429
              ? parseRetryAfterMs(response.headers.get('Retry-After'))
              : undefined,
        },
      );
    }
    if (response.status === 204) {
      return null;
    }
    return response.json().catch(() => null);
  }

  private itemBody(vaultId: string, title: string, value: string): unknown {
    return {
      title,
      vault: { id: vaultId },
      category: 'API_CREDENTIAL',
      fields: [{ label: 'value', type: 'CONCEALED', value }],
    };
  }

  async getItemByTitle(
    vaultId: string,
    title: string,
  ): Promise<OnePasswordVaultItem | null> {
    // The item-details route addresses items by UUID, never by title, so
    // resolve the title through the vault's item list first (summaries carry
    // no field values), then fetch details by the matched UUID.
    const summaries = await this.request(
      `/v1/vaults/${encodeURIComponent(vaultId)}/items`,
      { method: 'GET' },
    );
    const match = (Array.isArray(summaries) ? summaries : []).find(
      (entry) =>
        entry !== null &&
        typeof entry === 'object' &&
        (entry as ConnectItemResponse).title === title &&
        typeof (entry as ConnectItemResponse).id === 'string' &&
        ((entry as ConnectItemResponse).id as string).trim() !== '',
    ) as ConnectItemResponse | undefined;
    if (!match) {
      return null;
    }
    const itemId = match.id as string;
    let raw: unknown;
    try {
      raw = await this.request(
        `/v1/vaults/${encodeURIComponent(vaultId)}/items/${encodeURIComponent(itemId)}`,
        { method: 'GET' },
      );
    } catch (error) {
      if (error instanceof OnePasswordProviderError && error.status === 404) {
        return null;
      }
      throw error;
    }
    return raw === null ? null : parseConnectItem(raw);
  }

  async createItem(
    vaultId: string,
    title: string,
    value: string,
  ): Promise<OnePasswordVaultItem> {
    const raw = await this.request(
      `/v1/vaults/${encodeURIComponent(vaultId)}/items`,
      { method: 'POST', body: this.itemBody(vaultId, title, value) },
    );
    return parseConnectItem(raw);
  }

  async updateItem(
    vaultId: string,
    itemId: string,
    title: string,
    value: string,
  ): Promise<OnePasswordVaultItem> {
    const raw = await this.request(
      `/v1/vaults/${encodeURIComponent(vaultId)}/items/${encodeURIComponent(itemId)}`,
      { method: 'PUT', body: this.itemBody(vaultId, title, value) },
    );
    return parseConnectItem(raw);
  }

  async deleteItem(vaultId: string, itemId: string): Promise<void> {
    await this.request(
      `/v1/vaults/${encodeURIComponent(vaultId)}/items/${encodeURIComponent(itemId)}`,
      { method: 'DELETE' },
    );
  }
}

export type OnePasswordSecretStoreOptions = {
  /**
   * Provider mode. `'connect'` (default) talks to a self-deployed
   * Connect server; `'sdk'` (NOT-1484) talks to `@1password/sdk` with a
   * scoped service-account token and no Connect URL.
   */
  mode?: 'connect' | 'sdk';
  /** The single vault this store may use. Defaults to the env var. */
  vaultId?: string;
  /** Connect API token. Defaults to the env var; unused with an injected client. */
  connectToken?: string;
  /** Connect server base URL (required unless a client is injected). Defaults to the env var. */
  connectUrl?: string;
  /** Service-account token (sdk mode). Defaults to the env var. */
  serviceAccountToken?: string;
  /** Injected `@1password/sdk`-shaped client (sdk mode tests). */
  sdkClient?: OnePasswordSdkClientLike;
  /** SDK client factory override (sdk mode tests). */
  createSdkClientFn?: OnePasswordSdkClientFactory;
  /** Provider client override (tests inject a double; no live calls). */
  client?: OnePasswordVaultClient;
  /** Fetch override for the default HTTP client. */
  fetchFn?: typeof fetch;
  /** Delay between retries. Defaults to a real timer; tests inject virtual time. */
  sleep?: (ms: number) => Promise<void>;
  /** First backoff delay in ms; doubles per retry. Default 200. */
  baseDelayMs?: number;
  /** Retries after the first attempt. Default 2; never above 2. */
  maxRetries?: number;
};

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export class OnePasswordSecretStore implements SecretStore {
  private readonly vaultId: string;
  private readonly client: OnePasswordVaultClient;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly baseDelayMs: number;
  private readonly maxRetries: number;

  constructor(options: OnePasswordSecretStoreOptions = {}) {
    const vaultId = (
      options.vaultId ?? process.env[ONEPASSWORD_VAULT_ID_ENV_VAR]
    )?.trim();
    if (!vaultId) {
      throw new OnePasswordConfigError(
        `${ONEPASSWORD_VAULT_ID_ENV_VAR} is not set. Pin the single dedicated vault ` +
          'ID the Connect token may use; items from any other vault are rejected.',
        'missing',
      );
    }
    this.vaultId = vaultId;

    const maxRetries = options.maxRetries ?? ONEPASSWORD_MAX_RETRIES;
    if (
      !Number.isInteger(maxRetries) ||
      maxRetries < 0 ||
      maxRetries > ONEPASSWORD_MAX_RETRIES
    ) {
      throw new OnePasswordConfigError(
        `maxRetries must be an integer between 0 and ${ONEPASSWORD_MAX_RETRIES} ` +
          '(retries after the first attempt).',
        'invalid',
      );
    }
    this.maxRetries = maxRetries;
    this.baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    this.sleep = options.sleep ?? defaultSleep;
    const useSdk =
      options.mode === 'sdk' ||
      options.sdkClient !== undefined ||
      options.createSdkClientFn !== undefined ||
      (options.mode === undefined &&
        options.serviceAccountToken !== undefined &&
        options.client === undefined &&
        options.connectToken === undefined &&
        options.connectUrl === undefined);
    this.client =
      options.client ??
      (useSdk
        ? new OnePasswordSdkVaultClient({
            serviceAccountToken:
              options.serviceAccountToken ??
              process.env[ONEPASSWORD_SERVICE_ACCOUNT_TOKEN_ENV_VAR],
            client: options.sdkClient,
            createClientFn: options.createSdkClientFn,
          })
        : new OnePasswordConnectClient({
            connectToken:
              options.connectToken ??
              process.env[ONEPASSWORD_CONNECT_TOKEN_ENV_VAR] ??
              '',
            connectUrl:
              options.connectUrl ?? process.env[ONEPASSWORD_CONNECT_URL_ENV_VAR],
            fetchFn: options.fetchFn,
          }));
  }

  private assertAccount(account: string): void {
    if (!account || !account.trim()) {
      throw new Error('Invalid secret account name: account must be non-empty.');
    }
  }

  /**
   * Fail closed when the provider returns an item from another vault.
   * The message is a fixed string: provider-returned fields (title,
   * vault ID) are untrusted and must never be echoed into an error that
   * normal API logging may record.
   */
  private assertVault(item: OnePasswordVaultItem): OnePasswordVaultItem {
    if (item.vaultId !== this.vaultId) {
      throw new OnePasswordVaultMismatchError(
        '1Password item belongs to a different vault than the configured ' +
          'dedicated vault. Refusing to use it.',
      );
    }
    return item;
  }

  private surface(error: unknown, attempts: number): never {
    if (
      error instanceof OnePasswordAuthError ||
      error instanceof OnePasswordThrottledError ||
      error instanceof OnePasswordVaultMismatchError ||
      error instanceof OnePasswordConfigError
    ) {
      throw error;
    }
    if (error instanceof OnePasswordProviderError) {
      if (error.status === 401 || error.status === 403) {
        throw new OnePasswordAuthError(error.status);
      }
      if (error.status === 429) {
        throw new OnePasswordThrottledError(attempts);
      }
      throw new OnePasswordProviderError(
        error.status !== undefined
          ? `1Password provider request failed (status ${error.status}) after ${attempts} attempts.`
          : `1Password provider request failed after ${attempts} attempts.`,
        { status: error.status, retryable: error.retryable },
      );
    }
    // Fetch network failures surface from the HTTP client as retryable
    // provider errors; anything else is rethrown sanitized, never echoed.
    throw new OnePasswordProviderError(
      `1Password provider request failed after ${attempts} attempts.`,
      { retryable: true },
    );
  }

  private async withRetry<T>(operation: () => Promise<T>): Promise<T> {
    let retriesUsed = 0;
    for (;;) {
      try {
        return await operation();
      } catch (error) {
        const retryable =
          error instanceof OnePasswordProviderError &&
          error.retryable &&
          !(error instanceof OnePasswordThrottledError);
        if (!retryable || retriesUsed >= this.maxRetries) {
          this.surface(error, retriesUsed + 1);
        }
        const retryAfterMs =
          error instanceof OnePasswordProviderError ? error.retryAfterMs : undefined;
        const delay =
          retryAfterMs ?? this.baseDelayMs * 2 ** retriesUsed;
        retriesUsed += 1;
        await this.sleep(delay);
      }
    }
  }

  private async findItem(account: string): Promise<OnePasswordVaultItem | null> {
    const item = await this.withRetry(() =>
      this.client.getItemByTitle(this.vaultId, account),
    );
    return item === null ? null : this.assertVault(item);
  }

  /**
   * Create an item without ever blindly re-POSTing. A network error or
   * 5xx can lose the response after Connect committed the item, and item
   * titles are not an idempotency key — a second POST would leave a
   * duplicate secret that `delete()` (first title match only) misses.
   * So after an ambiguous failure, reconcile by title lookup first:
   * adopt the committed item (updating it by UUID if its value differs)
   * and only POST again when no such item exists. A 429 is unambiguous
   * (the request was rejected before processing) and retries directly.
   * Updates and deletes address items by UUID and stay plainly idempotent.
   */
  private async createItemIdempotent(
    account: string,
    value: string,
  ): Promise<void> {
    let retriesUsed = 0;
    for (;;) {
      try {
        const created = await this.client.createItem(
          this.vaultId,
          account,
          value,
        );
        this.assertVault(created);
        return;
      } catch (error) {
        const providerError =
          error instanceof OnePasswordProviderError ? error : undefined;
        const retryable =
          providerError?.retryable === true &&
          !(error instanceof OnePasswordThrottledError);
        if (!retryable || retriesUsed >= this.maxRetries) {
          this.surface(error, retriesUsed + 1);
        }
        const delay =
          providerError?.retryAfterMs ?? this.baseDelayMs * 2 ** retriesUsed;
        retriesUsed += 1;
        await this.sleep(delay);
        if (providerError?.status === 429) {
          continue;
        }
        const committed = await this.findItem(account);
        if (committed) {
          if (committed.value !== value) {
            const updated = await this.withRetry(() =>
              this.client.updateItem(this.vaultId, committed.id, account, value),
            );
            this.assertVault(updated);
          }
          return;
        }
      }
    }
  }

  async set(account: string, value: string): Promise<void> {
    this.assertAccount(account);
    const existing = await this.findItem(account);
    if (existing) {
      const updated = await this.withRetry(() =>
        this.client.updateItem(this.vaultId, existing.id, account, value),
      );
      this.assertVault(updated);
      return;
    }
    await this.createItemIdempotent(account, value);
  }

  async get(account: string): Promise<string | null> {
    this.assertAccount(account);
    const item = await this.findItem(account);
    return item?.value ?? null;
  }

  async delete(account: string): Promise<void> {
    this.assertAccount(account);
    const existing = await this.findItem(account);
    if (!existing) {
      return;
    }
    await this.withRetry(() => this.client.deleteItem(this.vaultId, existing.id));
  }

  async has(account: string): Promise<boolean> {
    this.assertAccount(account);
    return (await this.findItem(account)) !== null;
  }
}
