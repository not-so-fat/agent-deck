import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { 
  Service, 
  CreateServiceInput, 
  UpdateServiceInput,
  Deck,
  CreateDeckInput,
  UpdateDeckInput,
  DeckService,
  AddServiceToDeckInput,
  RemoveServiceFromDeckInput,
  ReorderDeckServicesInput,
  Credential,
  AddCredentialToDeckInput,
  RemoveCredentialFromDeckInput,
  DeckCredential,
  ExecRun,
  Playbook,
  CreatePlaybookInput,
  UpdatePlaybookInput,
  AddPlaybookToDeckInput,
  RemovePlaybookFromDeckInput,
  DeckPlaybook,
  PlaybookPatch,
  PlaybookVersion,
  CardUsageCardType,
  CardUsageEvent,
  normalizeCorrelationId,
  FeedbackSignal,
  FeedbackSignalSource,
  FeedbackSignalStatus,
  EvaluationScenario,
  EvaluationScenarioSchema,
  EvaluationScenarioStatus,
  CreateEvaluationScenarioInput,
  UpdateEvaluationScenarioInput,
  StoreCredentialMeta,
  StoreDeck,
  StorePlaybookFile,
  StoreService,
  normalizeOperatingInstructions,
} from '@agent-deck/shared';
import { 
  generateId,
  generateShortId,
} from '@agent-deck/shared';
import type { CollectionOAuthProbeRecord } from './collection-oauth-probe-record';

export const STORE_CONTENT_HASH = 'store_content_hash';
export const STORE_LAST_REINDEX = 'store_last_reindex';

/**
 * One-way hash for card-usage session correlation (NOT-292).
 *
 * The `x-agent-deck-session-id` header value is a live runtime-session
 * bearer: presenting it alone authenticates as that agent. It must never be
 * persisted verbatim nor exposed via the usage API, which any agent session
 * or notebook credential can call. SHA-256 keeps per-session correlation for
 * analysis while making the stored value unusable as a credential.
 */
export function hashCardUsageSessionId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  return createHash('sha256').update(trimmed, 'utf8').digest('hex');
}

export type StoreSnapshot = {
  services: StoreService[];
  credentials: StoreCredentialMeta[];
  playbooks: StorePlaybookFile[];
  decks: StoreDeck[];
};

export class DatabaseManager {
  private db: Database.Database;

  constructor(dbPath: string = 'agent_deck.db') {
    this.db = new Database(dbPath);
    this.createTables();
    this.migrate();
    this.createIndexes();
    this.seedUsageObservationStarts();
  }

  private tableExists(tableName: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName);
    return row !== undefined;
  }

  private addColumnIfMissing(tableName: string, columnName: string, definition: string): void {
    if (!this.tableExists(tableName)) {
      return;
    }

    const columns = this.db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === columnName)) {
      this.db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
    }
  }

  private indexExists(indexName: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get(indexName);
    return row !== undefined;
  }

  /**
   * Rename duplicate display names so a UNIQUE index can be applied.
   * Keeps the oldest row's name; suffixes later rows with " (imported N)".
   */
  private dedupeDisplayNames(
    table: 'decks' | 'credentials',
    column: 'name' | 'label',
  ): void {
    if (!this.tableExists(table)) {
      return;
    }

    const rows = this.db
      .prepare(
        `SELECT id, ${column} AS display_name FROM ${table} ORDER BY created_at ASC, id ASC`,
      )
      .all() as Array<{ id: string; display_name: string }>;

    const used = new Set<string>();
    const update = this.db.prepare(
      `UPDATE ${table} SET ${column} = @value WHERE id = @id`,
    );

    for (const row of rows) {
      const base = row.display_name?.trim() || (table === 'decks' ? 'Deck' : 'Key');
      if (!used.has(base)) {
        used.add(base);
        if (base !== row.display_name) {
          update.run({ id: row.id, value: base });
        }
        continue;
      }

      let candidate = `${base} (imported)`;
      let n = 2;
      while (used.has(candidate)) {
        candidate = `${base} (imported ${n})`;
        n += 1;
      }
      used.add(candidate);
      update.run({ id: row.id, value: candidate });
    }
  }

  private ensureUniqueDisplayNameIndex(
    table: 'decks' | 'credentials',
    column: 'name' | 'label',
    indexName: string,
  ): void {
    if (!this.tableExists(table) || this.indexExists(indexName)) {
      return;
    }
    this.dedupeDisplayNames(table, column);
    this.db.exec(
      `CREATE UNIQUE INDEX ${indexName} ON ${table} (${column})`,
    );
  }

  private migrate(): void {
    this.addColumnIfMissing('services', 'is_connected', 'BOOLEAN NOT NULL DEFAULT 0');
    this.addColumnIfMissing('services', 'last_ping', 'TEXT');
    this.addColumnIfMissing('services', 'credential_id', 'TEXT');
    this.addColumnIfMissing('services', 'icon_url', 'TEXT');
    this.addColumnIfMissing('services', 'disabled_tools', "TEXT NOT NULL DEFAULT '[]'");
    this.addColumnIfMissing('services', 'oauth_client_id', 'TEXT');
    this.addColumnIfMissing('services', 'oauth_client_secret', 'TEXT');
    this.addColumnIfMissing('services', 'oauth_authorization_url', 'TEXT');
    this.addColumnIfMissing('services', 'oauth_token_url', 'TEXT');
    this.addColumnIfMissing('services', 'oauth_redirect_uri', 'TEXT');
    this.addColumnIfMissing('services', 'oauth_scope', 'TEXT');
    this.addColumnIfMissing('services', 'oauth_access_token', 'TEXT');
    this.addColumnIfMissing('services', 'oauth_refresh_token', 'TEXT');
    this.addColumnIfMissing('services', 'oauth_token_expires_at', 'TEXT');
    this.addColumnIfMissing('services', 'oauth_has_token', 'BOOLEAN NOT NULL DEFAULT 0');
    // NOT-654: sticky rejected-grant flag (invalid_grant/invalid_client).
    // Host-local runtime state, carried across reindex like the token mirror.
    this.addColumnIfMissing('services', 'oauth_refresh_rejected', 'BOOLEAN NOT NULL DEFAULT 0');
    this.addColumnIfMissing('services', 'oauth_state', 'TEXT');
    this.addColumnIfMissing('services', 'local_command', 'TEXT');
    this.addColumnIfMissing('services', 'local_args', 'TEXT');
    this.addColumnIfMissing('services', 'local_working_dir', 'TEXT');
    this.addColumnIfMissing('services', 'local_env', 'TEXT');

    this.addColumnIfMissing('credentials', 'docs_url', 'TEXT');
    this.addColumnIfMissing('credentials', 'icon_url', 'TEXT');

    // Display names are how users/agents distinguish cards and decks (not UUIDs).
    this.ensureUniqueDisplayNameIndex('decks', 'name', 'decks_name_unique');
    this.ensureUniqueDisplayNameIndex('credentials', 'label', 'credentials_label_unique');

    // Deck description was never shown in UI — drop from existing DBs.
    this.dropColumnIfExists('decks', 'description');

    // NOT-374: cache of the `decks/<id>.md` instructions body; files stay authoritative.
    this.addColumnIfMissing(
      'decks',
      'operating_instructions',
      "TEXT NOT NULL DEFAULT ''",
    );

    this.addColumnIfMissing('playbook_patches', 'conflicts_json', 'TEXT');
    this.addColumnIfMissing('playbook_patches', 'superseded_by', 'TEXT');
    // NOT-1648: version snapshot a patch was proposed against (skill round-trip).
    this.addColumnIfMissing('playbook_patches', 'base_version_id', 'TEXT');

    // NOT-304: opaque run-correlation id on the normalized usage stream.
    // Nullable so pre-correlation stores stay valid with null.
    this.addColumnIfMissing('card_usage_events', 'correlation_id', 'TEXT');
    this.addColumnIfMissing(
      'evaluation_scenarios',
      'description',
      "TEXT NOT NULL DEFAULT ''",
    );

    // Feedback redesign: unreviewed → open (link-on-propose / actioned-on-accept).
    if (this.tableExists('feedback_signals')) {
      this.db
        .prepare(`UPDATE feedback_signals SET status = 'open' WHERE status = 'unreviewed'`)
        .run();
    }

    this.migrateCollectionOAuthProbeCacheToIdentityKey();
  }

  /** NOT-763 repair: key probe cache by discovery identity, not service id. */
  private migrateCollectionOAuthProbeCacheToIdentityKey(): void {
    if (!this.tableExists('collection_oauth_probe_cache')) {
      return;
    }

    const columns = this.db
      .prepare('PRAGMA table_info(collection_oauth_probe_cache)')
      .all() as Array<{ name: string; pk: number }>;
    const pkColumn = columns.find((column) => column.pk === 1);
    if (pkColumn?.name === 'discovery_identity') {
      return;
    }

    this.db.exec('DROP TABLE IF EXISTS collection_oauth_probe_cache_identity');

    const migrate = this.db.transaction(() => {
      this.db.exec(`
        CREATE TABLE collection_oauth_probe_cache_identity (
          discovery_identity TEXT PRIMARY KEY,
          oauth_required INTEGER,
          probed_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          next_retry_at TEXT,
          failure_count INTEGER NOT NULL DEFAULT 0
        )
      `);

      this.db.exec(`
        INSERT INTO collection_oauth_probe_cache_identity (
          discovery_identity, oauth_required, probed_at, expires_at, next_retry_at, failure_count
        )
        SELECT
          o1.discovery_identity,
          o1.oauth_required,
          o1.probed_at,
          o1.expires_at,
          o1.next_retry_at,
          o1.failure_count
        FROM collection_oauth_probe_cache o1
        INNER JOIN (
          SELECT discovery_identity, MAX(probed_at) AS probed_at
          FROM collection_oauth_probe_cache
          GROUP BY discovery_identity
        ) latest
          ON latest.discovery_identity = o1.discovery_identity
         AND latest.probed_at = o1.probed_at
        WHERE o1.service_id = (
          SELECT o2.service_id
          FROM collection_oauth_probe_cache o2
          WHERE o2.discovery_identity = o1.discovery_identity
            AND o2.probed_at = o1.probed_at
          ORDER BY o2.service_id ASC
          LIMIT 1
        )
      `);

      this.db.exec('DROP TABLE collection_oauth_probe_cache');
      this.db.exec(
        'ALTER TABLE collection_oauth_probe_cache_identity RENAME TO collection_oauth_probe_cache',
      );
    });

    try {
      migrate();
    } catch (error) {
      this.db.exec('DROP TABLE IF EXISTS collection_oauth_probe_cache_identity');
      throw error;
    }
  }

  private dropColumnIfExists(tableName: string, columnName: string): void {
    if (!this.tableExists(tableName)) {
      return;
    }
    const columns = this.db
      .prepare(`PRAGMA table_info(${tableName})`)
      .all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === columnName)) {
      return;
    }
    this.db.exec(`ALTER TABLE ${tableName} DROP COLUMN ${columnName}`);
  }

  private createTables(): void {
    // Services table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS services (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL CHECK (type IN ('mcp', 'a2a', 'local-mcp')),
        url TEXT NOT NULL,
        health TEXT NOT NULL DEFAULT 'unknown',
        description TEXT,
        card_color TEXT NOT NULL DEFAULT '#7ed4da',
        is_connected BOOLEAN NOT NULL DEFAULT 0,
        last_ping TEXT,
        registered_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        headers TEXT,
        
        -- OAuth fields
        oauth_client_id TEXT,
        oauth_client_secret TEXT,
        oauth_authorization_url TEXT,
        oauth_token_url TEXT,
        oauth_redirect_uri TEXT,
        oauth_scope TEXT,
        oauth_access_token TEXT,
        oauth_refresh_token TEXT,
        oauth_token_expires_at TEXT,
        oauth_state TEXT,
        
        -- Local MCP server fields
        local_command TEXT,
        local_args TEXT,
        local_working_dir TEXT,
        local_env TEXT
      )
    `);

    // Decks table (name UNIQUE via decks_name_unique index — see migrate())
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS decks (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        is_active BOOLEAN NOT NULL DEFAULT 0,
        operating_instructions TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);

    // Deck services junction table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS deck_services (
        deck_id TEXT NOT NULL,
        service_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        FOREIGN KEY (deck_id) REFERENCES decks (id) ON DELETE CASCADE,
        FOREIGN KEY (service_id) REFERENCES services (id) ON DELETE CASCADE,
        PRIMARY KEY (deck_id, service_id)
      )
    `);

    // Credentials table (metadata only — secrets in Keychain; label UNIQUE via index)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS credentials (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        scheme TEXT NOT NULL CHECK (scheme IN ('bearer', 'header', 'http_basic_user')),
        header_name TEXT,
        env_name TEXT NOT NULL,
        keychain_account TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);

    // Deck credentials junction table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS deck_credentials (
        deck_id TEXT NOT NULL,
        credential_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        FOREIGN KEY (deck_id) REFERENCES decks (id) ON DELETE CASCADE,
        FOREIGN KEY (credential_id) REFERENCES credentials (id) ON DELETE CASCADE,
        PRIMARY KEY (deck_id, credential_id)
      )
    `);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS playbooks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL UNIQUE,
        body TEXT NOT NULL DEFAULT '',
        triggers TEXT NOT NULL DEFAULT '[]',
        depends_on_credentials TEXT NOT NULL DEFAULT '[]',
        depends_on_services TEXT NOT NULL DEFAULT '[]',
        exec_command TEXT,
        skill_path TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS deck_playbooks (
        deck_id TEXT NOT NULL,
        playbook_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        FOREIGN KEY (deck_id) REFERENCES decks (id) ON DELETE CASCADE,
        FOREIGN KEY (playbook_id) REFERENCES playbooks (id) ON DELETE CASCADE,
        PRIMARY KEY (deck_id, playbook_id)
      )
    `);

    // Exec audit log (credential ids only, never secret values)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS exec_runs (
        id TEXT PRIMARY KEY,
        deck_id TEXT,
        manifest_path TEXT,
        command TEXT NOT NULL,
        exit_code INTEGER,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        FOREIGN KEY (deck_id) REFERENCES decks (id) ON DELETE SET NULL
      )
    `);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS exec_run_credentials (
        exec_run_id TEXT NOT NULL,
        credential_id TEXT NOT NULL,
        FOREIGN KEY (exec_run_id) REFERENCES exec_runs (id) ON DELETE CASCADE,
        FOREIGN KEY (credential_id) REFERENCES credentials (id) ON DELETE CASCADE,
        PRIMARY KEY (exec_run_id, credential_id)
      )
    `);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS playbook_patches (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        playbook_id TEXT,
        ops_json TEXT NOT NULL,
        rationale TEXT NOT NULL,
        source TEXT NOT NULL,
        source_ref TEXT,
        evidence_json TEXT,
        base_version_id TEXT,
        status TEXT NOT NULL DEFAULT 'proposed',
        rejection_reason TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        FOREIGN KEY (playbook_id) REFERENCES playbooks (id) ON DELETE SET NULL
      )
    `);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS playbook_versions (
        id TEXT PRIMARY KEY,
        playbook_id TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        triggers TEXT NOT NULL DEFAULT '[]',
        patch_id TEXT,
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (playbook_id) REFERENCES playbooks (id) ON DELETE CASCADE,
        FOREIGN KEY (patch_id) REFERENCES playbook_patches (id) ON DELETE SET NULL
      )
    `);

    // Normalized, privacy-safe card-usage events (NOT-292). No payloads,
    // arguments, results, URLs, headers, or secrets are stored here.
    // NOT-304 adds the nullable opaque run-correlation id (observability
    // metadata only — never authority).
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS card_usage_events (
        id TEXT PRIMARY KEY,
        card_type TEXT NOT NULL,
        card_id TEXT NOT NULL,
        deck_id TEXT,
        action TEXT NOT NULL,
        success INTEGER,
        source TEXT NOT NULL,
        session_id TEXT,
        correlation_id TEXT,
        created_at TEXT NOT NULL
      )
    `);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS feedback_signals (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        source_ref TEXT,
        failure_summary TEXT NOT NULL,
        user_feedback_excerpt TEXT NOT NULL,
        corrected_output_hint TEXT,
        candidate_playbook_id TEXT,
        candidate_deck_id TEXT,
        linked_patch_id TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        created_at TEXT NOT NULL,
        FOREIGN KEY (candidate_playbook_id) REFERENCES playbooks (id) ON DELETE SET NULL,
        FOREIGN KEY (candidate_deck_id) REFERENCES decks (id) ON DELETE SET NULL,
        FOREIGN KEY (linked_patch_id) REFERENCES playbook_patches (id) ON DELETE SET NULL
      )
    `);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS evaluation_scenarios (
        id TEXT PRIMARY KEY,
        target_playbook_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        task_input TEXT NOT NULL DEFAULT '',
        historical_failed_output TEXT,
        expectations_json TEXT NOT NULL DEFAULT '[]',
        source_signal_ids_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'ready', 'retired')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (target_playbook_id) REFERENCES playbooks (id)
      )
    `);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS deck_workspaces (
        workspace_root TEXT NOT NULL,
        deck_id TEXT NOT NULL,
        last_bound_at TEXT NOT NULL,
        PRIMARY KEY (workspace_root, deck_id),
        FOREIGN KEY (deck_id) REFERENCES decks (id) ON DELETE CASCADE
      )
    `);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS store_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `);

    // NOT-763: background MCP OAuth-required discovery cache for collection warnings.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS collection_oauth_probe_cache (
        discovery_identity TEXT PRIMARY KEY,
        oauth_required INTEGER,
        probed_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        next_retry_at TEXT,
        failure_count INTEGER NOT NULL DEFAULT 0
      )
    `);
  }

  hasAnyServices(): boolean {
    const row = this.db.prepare('SELECT 1 FROM services LIMIT 1').get();
    return row !== undefined;
  }

  getStoreMeta(key: string): string | null {
    const row = this.db
      .prepare('SELECT value FROM store_meta WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setStoreMeta(key: string, value: string): void {
    this.db.prepare(`
      INSERT INTO store_meta (key, value)
      VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, value);
  }

  getCollectionOAuthProbeCache(
    discoveryIdentity: string,
  ): CollectionOAuthProbeRecord | null {
    const row = this.db
      .prepare(
        `SELECT discovery_identity, oauth_required, probed_at, expires_at, next_retry_at, failure_count
         FROM collection_oauth_probe_cache WHERE discovery_identity = ?`,
      )
      .get(discoveryIdentity) as
      | {
          discovery_identity: string;
          oauth_required: number | null;
          probed_at: string;
          expires_at: string;
          next_retry_at: string | null;
          failure_count: number;
        }
      | undefined;

    if (!row) {
      return null;
    }

    return {
      discoveryIdentity: row.discovery_identity,
      oauthRequired:
        row.oauth_required === null
          ? null
          : row.oauth_required !== 0,
      probedAt: row.probed_at,
      expiresAt: row.expires_at,
      nextRetryAt: row.next_retry_at,
      failureCount: row.failure_count,
    };
  }

  upsertCollectionOAuthProbeCache(record: CollectionOAuthProbeRecord): void {
    const oauthRequiredSql =
      record.oauthRequired === null || record.oauthRequired === undefined
        ? null
        : record.oauthRequired
          ? 1
          : 0;

    this.db
      .prepare(
        `INSERT INTO collection_oauth_probe_cache (
          discovery_identity, oauth_required, probed_at, expires_at, next_retry_at, failure_count
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(discovery_identity) DO UPDATE SET
          oauth_required = excluded.oauth_required,
          probed_at = excluded.probed_at,
          expires_at = excluded.expires_at,
          next_retry_at = excluded.next_retry_at,
          failure_count = excluded.failure_count`,
      )
      .run(
        record.discoveryIdentity,
        oauthRequiredSql,
        record.probedAt,
        record.expiresAt,
        record.nextRetryAt,
        record.failureCount,
      );
  }

  deleteCollectionOAuthProbeCacheByIdentity(discoveryIdentity: string): void {
    this.db
      .prepare(
        'DELETE FROM collection_oauth_probe_cache WHERE discovery_identity = ?',
      )
      .run(discoveryIdentity);
  }

  clearCollectionOAuthProbeCache(): void {
    this.db.prepare('DELETE FROM collection_oauth_probe_cache').run();
  }

  applyStoreSnapshot(snapshot: StoreSnapshot, contentHash: string): void {
    const now = new Date().toISOString();
    const existingCredentials = new Map(
      (
        this.db
          .prepare(
            'SELECT id, keychain_account, created_at, icon_url FROM credentials',
          )
          .all() as Array<{
          id: string;
          keychain_account: string;
          created_at: string;
          icon_url: string | null;
        }>
      ).map((row) => [row.id, row]),
    );
    // NOT-639: OAuth token state is host-local (tokens live in the vault, never
    // in store files), so carry the SQLite mirror of it across the rebuild.
    // Dropping it made a reindexed card look token-less with no expiry, so an
    // expired access token was never refreshed nor retried.
    const existingOAuthState = new Map(
      (
        this.db
          .prepare(
            'SELECT id, oauth_token_expires_at, oauth_has_token, oauth_refresh_rejected FROM services',
          )
          .all() as Array<{
          id: string;
          oauth_token_expires_at: string | null;
          oauth_has_token: number | null;
          oauth_refresh_rejected: number | null;
        }>
      ).map((row) => [row.id, row]),
    );
    const existingDecks = new Map(
      (
        this.db
          .prepare('SELECT id, is_active FROM decks')
          .all() as Array<{ id: string; is_active: number }>
      ).map((row) => [row.id, row]),
    );

    const insertService = this.db.prepare(`
      INSERT INTO services (
        id, name, type, url, health, description, card_color, is_connected,
        registered_at, updated_at, headers, credential_id, icon_url,
        disabled_tools, oauth_client_id, oauth_client_secret,
        oauth_authorization_url, oauth_token_url, oauth_redirect_uri,
        oauth_scope, oauth_access_token, oauth_refresh_token,
        oauth_token_expires_at, oauth_has_token, oauth_refresh_rejected,
        oauth_state, local_command,
        local_args, local_working_dir, local_env
      ) VALUES (
        @id, @name, @type, @url, 'unknown', @description, @card_color, 0,
        @registered_at, @updated_at, @headers, @credential_id, @icon_url,
        @disabled_tools, @oauth_client_id, NULL, @oauth_authorization_url,
        @oauth_token_url, @oauth_redirect_uri, @oauth_scope, NULL, NULL,
        @oauth_token_expires_at, @oauth_has_token, @oauth_refresh_rejected,
        NULL, @local_command,
        @local_args, @local_working_dir, NULL
      )
    `);
    const insertCredential = this.db.prepare(`
      INSERT INTO credentials (
        id, label, scheme, header_name, env_name, keychain_account, tags,
        docs_url, icon_url, created_at, updated_at
      ) VALUES (
        @id, @label, @scheme, @header_name, @env_name, @keychain_account, @tags,
        @docs_url, @icon_url, @created_at, @updated_at
      )
    `);
    const insertPlaybook = this.db.prepare(`
      INSERT INTO playbooks (
        id, title, body, triggers, depends_on_credentials, depends_on_services,
        exec_command, skill_path, created_at, updated_at
      ) VALUES (
        @id, @title, @body, @triggers, @depends_on_credentials,
        @depends_on_services, @exec_command, @skill_path, @created_at, @updated_at
      )
    `);
    const insertDeck = this.db.prepare(`
      INSERT INTO decks (id, name, is_active, operating_instructions, created_at, updated_at)
      VALUES (@id, @name, @is_active, @operating_instructions, @created_at, @updated_at)
    `);
    const insertDeckService = this.db.prepare(`
      INSERT INTO deck_services (deck_id, service_id, position)
      VALUES (@deck_id, @service_id, @position)
    `);
    const insertDeckCredential = this.db.prepare(`
      INSERT INTO deck_credentials (deck_id, credential_id, position)
      VALUES (@deck_id, @credential_id, @position)
    `);
    const insertDeckPlaybook = this.db.prepare(`
      INSERT INTO deck_playbooks (deck_id, playbook_id, position)
      VALUES (@deck_id, @playbook_id, @position)
    `);
    const setContentHash = this.db.prepare(`
      INSERT INTO store_meta (key, value)
      VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);

    const replace = this.db.transaction(() => {
      this.db.exec(`
        DELETE FROM deck_services;
        DELETE FROM deck_credentials;
        DELETE FROM deck_playbooks;
        DELETE FROM decks;
        DELETE FROM services;
        DELETE FROM credentials;
        DELETE FROM playbooks;
      `);

      for (const service of snapshot.services) {
        const oauthState = existingOAuthState.get(service.id);
        insertService.run({
          oauth_token_expires_at: oauthState?.oauth_token_expires_at ?? null,
          oauth_has_token: oauthState?.oauth_has_token ? 1 : 0,
          oauth_refresh_rejected: oauthState?.oauth_refresh_rejected ? 1 : 0,
          id: service.id,
          name: service.name,
          type: service.type,
          url: service.url,
          description: service.description ?? null,
          card_color: service.cardColor ?? '#7ed4da',
          registered_at: now,
          updated_at: now,
          headers: service.headers ? JSON.stringify(service.headers) : null,
          credential_id: service.credentialId ?? null,
          icon_url: service.iconUrl ?? null,
          disabled_tools: JSON.stringify(service.disabledToolNames),
          oauth_client_id: service.oauthClientId ?? null,
          oauth_authorization_url: service.oauthAuthorizationUrl ?? null,
          oauth_token_url: service.oauthTokenUrl ?? null,
          oauth_redirect_uri: service.oauthRedirectUri ?? null,
          oauth_scope: service.oauthScope ?? null,
          local_command: service.localCommand ?? null,
          local_args: service.localArgs ? JSON.stringify(service.localArgs) : null,
          local_working_dir: service.localWorkingDir ?? null,
        });
      }

      for (const credential of snapshot.credentials) {
        const existing = existingCredentials.get(credential.id);
        insertCredential.run({
          id: credential.id,
          label: credential.label,
          scheme: credential.scheme,
          header_name: credential.headerName ?? null,
          env_name: credential.envName,
          keychain_account: existing?.keychain_account ?? credential.id,
          tags: JSON.stringify(credential.tags),
          docs_url: credential.docsUrl ?? null,
          icon_url: existing?.icon_url ?? null,
          created_at: existing?.created_at ?? now,
          updated_at: now,
        });
      }

      for (const playbook of snapshot.playbooks) {
        insertPlaybook.run({
          id: playbook.id,
          title: playbook.title,
          body: playbook.body,
          triggers: JSON.stringify(playbook.triggers),
          depends_on_credentials: JSON.stringify(
            playbook.dependsOnCredentialIds,
          ),
          depends_on_services: JSON.stringify(playbook.dependsOnServiceIds),
          exec_command: playbook.exec ?? null,
          skill_path: playbook.skill ?? null,
          created_at: playbook.createdAt,
          updated_at: playbook.updatedAt,
        });
      }

      for (const deck of snapshot.decks) {
        insertDeck.run({
          id: deck.id,
          name: deck.name,
          is_active: existingDecks.get(deck.id)?.is_active ?? 0,
          operating_instructions: deck.operatingInstructions ?? '',
          created_at: deck.createdAt,
          updated_at: deck.updatedAt,
        });
      }

      for (const deck of snapshot.decks) {
        deck.serviceIds.forEach((serviceId, position) => {
          insertDeckService.run({
            deck_id: deck.id,
            service_id: serviceId,
            position,
          });
        });
        deck.credentialIds.forEach((credentialId, position) => {
          insertDeckCredential.run({
            deck_id: deck.id,
            credential_id: credentialId,
            position,
          });
        });
        deck.playbookIds.forEach((playbookId, position) => {
          insertDeckPlaybook.run({
            deck_id: deck.id,
            playbook_id: playbookId,
            position,
          });
        });
      }

      setContentHash.run(STORE_CONTENT_HASH, contentHash);
    });

    const foreignKeysEnabled =
      Number(this.db.pragma('foreign_keys', { simple: true })) === 1;
    if (foreignKeysEnabled) {
      this.db.pragma('foreign_keys = OFF');
    }
    try {
      replace();
    } finally {
      if (foreignKeysEnabled) {
        this.db.pragma('foreign_keys = ON');
      }
    }
  }

  private createIndexes(): void {
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_services_type ON services(type);
      CREATE INDEX IF NOT EXISTS idx_services_connected ON services(is_connected);
      CREATE INDEX IF NOT EXISTS idx_decks_active ON decks(is_active);
      CREATE INDEX IF NOT EXISTS idx_deck_services_position ON deck_services(position);
      CREATE INDEX IF NOT EXISTS idx_credentials_env_name ON credentials(env_name);
      CREATE INDEX IF NOT EXISTS idx_deck_credentials_position ON deck_credentials(position);
      CREATE INDEX IF NOT EXISTS idx_deck_playbooks_position ON deck_playbooks(position);
      CREATE INDEX IF NOT EXISTS idx_exec_runs_started_at ON exec_runs(started_at);
      CREATE INDEX IF NOT EXISTS idx_playbook_patches_status ON playbook_patches(status);
      CREATE INDEX IF NOT EXISTS idx_playbook_versions_playbook ON playbook_versions(playbook_id);
      CREATE INDEX IF NOT EXISTS idx_card_usage_card ON card_usage_events(card_type, card_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_card_usage_time ON card_usage_events(created_at, id);
      CREATE INDEX IF NOT EXISTS idx_card_usage_correlation ON card_usage_events(correlation_id, created_at, id);
      CREATE INDEX IF NOT EXISTS idx_feedback_signals_status ON feedback_signals(status);
      CREATE INDEX IF NOT EXISTS idx_feedback_signals_playbook ON feedback_signals(candidate_playbook_id);
      CREATE INDEX IF NOT EXISTS idx_feedback_signals_linked_patch ON feedback_signals(linked_patch_id);
      CREATE INDEX IF NOT EXISTS idx_evaluation_scenarios_playbook_status
        ON evaluation_scenarios(target_playbook_id, status);
    `);
  }

  private mapCredentialRow(row: any): Credential {
    return {
      id: row.id,
      label: row.label,
      scheme: row.scheme,
      headerName: row.header_name ?? undefined,
      envName: row.env_name,
      keychainAccount: row.keychain_account,
      tags: row.tags ? JSON.parse(row.tags) : [],
      docsUrl: row.docs_url ?? undefined,
      iconUrl: row.icon_url ?? undefined,
      hasSecret: false,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async getDeckCredentialsForDeck(deckId: string): Promise<Credential[]> {
    return this.loadCredentialsForDecks([deckId]).get(deckId) ?? [];
  }

  // Service operations
  async createService(input: CreateServiceInput): Promise<Service> {
    const now = new Date().toISOString();
    const service: Service = {
      id: generateId(),
      ...input,
      health: 'unknown',
      cardColor: input.cardColor || '#7ed4da',
      isConnected: false,
      lastPing: undefined,
      registeredAt: now,
      updatedAt: now,
      headers: input.headers,
      oauthClientId: input.oauthClientId,
      oauthClientSecret: input.oauthClientSecret,
      oauthAuthorizationUrl: input.oauthAuthorizationUrl,
      oauthTokenUrl: input.oauthTokenUrl,
      oauthRedirectUri: input.oauthRedirectUri,
      oauthScope: input.oauthScope,
      oauthAccessToken: undefined,
      oauthRefreshToken: undefined,
      oauthTokenExpiresAt: undefined,
      oauthState: undefined,
      localCommand: input.localCommand,
      localArgs: input.localArgs,
      localWorkingDir: input.localWorkingDir,
      localEnv: input.localEnv,
      credentialId: input.credentialId,
      iconUrl: input.iconUrl,
      disabledToolNames: [],
    };

    const stmt = this.db.prepare(`
      INSERT INTO services (
        id, name, type, url, health, description, card_color, is_connected,
        registered_at, updated_at, headers, credential_id, icon_url,
        oauth_client_id, oauth_client_secret, oauth_authorization_url,
        oauth_token_url, oauth_redirect_uri, oauth_scope,
        local_command, local_args, local_working_dir, local_env
      ) VALUES (
        @id, @name, @type, @url, @health, @description, @card_color, @is_connected,
        @registered_at, @updated_at, @headers, @credential_id, @icon_url,
        @oauth_client_id, @oauth_client_secret, @oauth_authorization_url,
        @oauth_token_url, @oauth_redirect_uri, @oauth_scope,
        @local_command, @local_args, @local_working_dir, @local_env
      )
    `);

    try {
      stmt.run({
        id: service.id,
        name: service.name,
        type: service.type,
        url: service.url,
        health: service.health,
        description: service.description,
        card_color: service.cardColor,
        is_connected: service.isConnected ? 1 : 0,
        registered_at: service.registeredAt,
        updated_at: service.updatedAt,
        headers: service.headers ? JSON.stringify(service.headers) : null,
        credential_id: service.credentialId ?? null,
        icon_url: service.iconUrl ?? null,
        oauth_client_id: service.oauthClientId,
        oauth_client_secret: service.oauthClientSecret,
        oauth_authorization_url: service.oauthAuthorizationUrl,
        oauth_token_url: service.oauthTokenUrl,
        oauth_redirect_uri: service.oauthRedirectUri,
        oauth_scope: service.oauthScope,
        local_command: service.localCommand,
        local_args: service.localArgs ? JSON.stringify(service.localArgs) : null,
        local_working_dir: service.localWorkingDir,
        local_env: service.localEnv ? JSON.stringify(service.localEnv) : null,
      });
    } catch (error) {
      this.throwIfUniqueConstraint(error, 'service', 'name');
    }

    return service;
  }

  private mapServiceRow(row: any): Service {
    return {
      id: row.id,
      name: row.name,
      type: row.type,
      url: row.url,
      health: row.health,
      description: row.description,
      cardColor: row.card_color,
      isConnected: Boolean(row.is_connected),
      lastPing: row.last_ping,
      registeredAt: row.registered_at,
      updatedAt: row.updated_at,
      headers: row.headers ? JSON.parse(row.headers) : null,
      oauthClientId: row.oauth_client_id,
      oauthClientSecret: row.oauth_client_secret,
      oauthAuthorizationUrl: row.oauth_authorization_url,
      oauthTokenUrl: row.oauth_token_url,
      oauthRedirectUri: row.oauth_redirect_uri,
      oauthScope: row.oauth_scope,
      oauthAccessToken: row.oauth_access_token,
      oauthRefreshToken: row.oauth_refresh_token,
      oauthTokenExpiresAt: row.oauth_token_expires_at,
      oauthHasToken: Boolean(row.oauth_has_token),
      oauthRefreshRejected: Boolean(row.oauth_refresh_rejected),
      oauthState: row.oauth_state,
      localCommand: row.local_command,
      localArgs: row.local_args ? JSON.parse(row.local_args) : null,
      localWorkingDir: row.local_working_dir,
      localEnv: row.local_env ? JSON.parse(row.local_env) : null,
      credentialId: row.credential_id ?? undefined,
      iconUrl: row.icon_url ?? undefined,
      disabledToolNames: row.disabled_tools ? JSON.parse(row.disabled_tools) : [],
    };
  }

  async getService(id: string): Promise<Service | null> {
    const stmt = this.db.prepare('SELECT * FROM services WHERE id = ?');
    const row = stmt.get(id) as any;
    
    if (!row) return null;
    
    return this.mapServiceRow(row);
  }

  async getAllServices(): Promise<Service[]> {
    const stmt = this.db.prepare('SELECT * FROM services ORDER BY registered_at DESC');
    const rows = stmt.all() as any[];
    
    return rows.map((row) => this.mapServiceRow(row));
  }

  applyGeneratedServiceIcon(
    id: string,
    expectedUrl: string,
    iconUrl: string,
    publishIcon: () => void,
  ): boolean {
    return this.db.transaction(() => {
      const result = this.db.prepare(`
        UPDATE services SET icon_url = @iconUrl, updated_at = @updatedAt
        WHERE id = @id AND url = @expectedUrl
          AND (icon_url IS NULL OR icon_url = '' OR icon_url = @iconUrl)
      `).run({ id, expectedUrl, iconUrl, updatedAt: new Date().toISOString() });
      if (!result.changes) return false;
      publishIcon();
      return true;
    }).immediate();
  }

  async updateService(id: string, input: UpdateServiceInput): Promise<Service | null> {
    const row = this.db.prepare('SELECT * FROM services WHERE id = ?').get(id);
    if (!row) return null;
    const existing = this.mapServiceRow(row);

    const updated: Service = {
      ...existing,
      ...input,
      updatedAt: new Date().toISOString(),
    };

    if (
      updated.url !== existing.url &&
      input.iconUrl === undefined &&
      existing.iconUrl === `/api/services/${id}/icon`
    ) {
      updated.iconUrl = undefined;
    }

    const stmt = this.db.prepare(`
      UPDATE services SET
        name = @name, url = @url, description = @description, card_color = @card_color,
        updated_at = @updated_at, headers = @headers, credential_id = @credential_id,
        icon_url = @icon_url,
        oauth_client_id = @oauth_client_id, oauth_client_secret = @oauth_client_secret,
        oauth_authorization_url = @oauth_authorization_url, oauth_token_url = @oauth_token_url,
        oauth_redirect_uri = @oauth_redirect_uri, oauth_scope = @oauth_scope,
        local_command = @local_command, local_args = @local_args,
        local_working_dir = @local_working_dir, local_env = @local_env
      WHERE id = @id
    `);

    stmt.run({
      id: updated.id,
      name: updated.name,
      url: updated.url,
      description: updated.description,
      card_color: updated.cardColor,
      updated_at: updated.updatedAt,
      headers: updated.headers ? JSON.stringify(updated.headers) : null,
      credential_id: updated.credentialId ?? null,
      icon_url: updated.iconUrl ?? null,
      oauth_client_id: updated.oauthClientId,
      oauth_client_secret: updated.oauthClientSecret,
      oauth_authorization_url: updated.oauthAuthorizationUrl,
      oauth_token_url: updated.oauthTokenUrl,
      oauth_redirect_uri: updated.oauthRedirectUri,
      oauth_scope: updated.oauthScope,
      local_command: updated.localCommand,
      local_args: updated.localArgs ? JSON.stringify(updated.localArgs) : null,
      local_working_dir: updated.localWorkingDir,
      local_env: updated.localEnv ? JSON.stringify(updated.localEnv) : null,
    });

    return updated;
  }

  async updateServiceDisabledTools(id: string, disabledTools: string[]): Promise<Service | null> {
    const existing = await this.getService(id);
    if (!existing) {
      return null;
    }

    const stmt = this.db.prepare(`
      UPDATE services SET
        disabled_tools = @disabled_tools,
        updated_at = @updated_at
      WHERE id = @id
    `);

    stmt.run({
      id,
      disabled_tools: JSON.stringify(disabledTools),
      updated_at: new Date().toISOString(),
    });

    return this.getService(id);
  }

  async deleteService(id: string): Promise<boolean> {
    const stmt = this.db.prepare('DELETE FROM services WHERE id = ?');
    const result = stmt.run(id);
    return result.changes > 0;
  }

  async updateServiceStatus(id: string, isConnected: boolean, health: string, lastPing?: string): Promise<void> {
    const stmt = this.db.prepare(`
      UPDATE services SET
        is_connected = @is_connected,
        health = @health,
        last_ping = @last_ping,
        updated_at = @updated_at
      WHERE id = @id
    `);

    stmt.run({
      id,
      is_connected: isConnected ? 1 : 0,
      health,
      last_ping: lastPing,
      updated_at: new Date().toISOString(),
    });
  }

  /**
   * NOT-654: persist the classified rejected-grant state. Set when the token
   * endpoint answers a `refresh_token` grant with `invalid_grant` or
   * `invalid_client`; cleared only after a new token is durably stored
   * (successful refresh or reconnect), so a restart never resurrects a
   * dead grant as `ok`.
   */
  async setOAuthRefreshRejected(id: string, rejected: boolean): Promise<void> {
    const stmt = this.db.prepare(`
      UPDATE services SET
        oauth_refresh_rejected = @oauth_refresh_rejected,
        updated_at = @updated_at
      WHERE id = @id
    `);
    stmt.run({
      id,
      oauth_refresh_rejected: rejected ? 1 : 0,
      updated_at: new Date().toISOString(),
    });
  }

  /** Clears legacy token columns; secrets live in OAuthTokenVault. */
  async clearOAuthTokensFromDb(
    id: string,
    options: {
      expiresAt?: string | null;
      hasToken?: boolean;
      refreshRejected?: boolean;
    } = {},
  ): Promise<void> {
    const service = await this.getService(id);
    let headers = service?.headers ? { ...service.headers } : null;
    if (headers?.Authorization) {
      delete headers.Authorization;
      if (Object.keys(headers).length === 0) {
        headers = null;
      }
    }

    const fields = [
      'oauth_access_token = NULL',
      'oauth_refresh_token = NULL',
      'headers = @headers',
      'updated_at = @updated_at',
    ];
    const params: Record<string, unknown> = {
      id,
      headers: headers ? JSON.stringify(headers) : null,
      updated_at: new Date().toISOString(),
    };

    if (options.expiresAt !== undefined) {
      fields.push('oauth_token_expires_at = @oauth_token_expires_at');
      params.oauth_token_expires_at = options.expiresAt;
    }
    if (options.hasToken !== undefined) {
      fields.push('oauth_has_token = @oauth_has_token');
      params.oauth_has_token = options.hasToken ? 1 : 0;
    }
    if (options.refreshRejected !== undefined) {
      fields.push('oauth_refresh_rejected = @oauth_refresh_rejected');
      params.oauth_refresh_rejected = options.refreshRejected ? 1 : 0;
    }

    const stmt = this.db.prepare(`
      UPDATE services SET ${fields.join(', ')} WHERE id = @id
    `);
    stmt.run(params);
  }

  private throwIfUniqueConstraint(
    error: unknown,
    entity: string,
    field: string,
  ): never {
    const code =
      error && typeof error === 'object' && 'code' in error
        ? String((error as { code: unknown }).code)
        : '';
    const message = error instanceof Error ? error.message : String(error);
    if (
      code.includes('CONSTRAINT') ||
      message.includes('UNIQUE constraint failed')
    ) {
      throw new Error(`A ${entity} with that ${field} already exists`);
    }
    throw error;
  }

  // Deck operations
  async createDeck(input: CreateDeckInput): Promise<Deck> {
    const now = new Date().toISOString();
    const deck: Deck = {
      id: generateId(),
      name: input.name,
      isActive: input.isActive || false,
      operatingInstructions: normalizeOperatingInstructions(
        input.operatingInstructions ?? '',
      ),
      services: [],
      credentials: [],
      playbooks: [],
      createdAt: now,
      updatedAt: now,
    };

    const stmt = this.db.prepare(`
      INSERT INTO decks (id, name, is_active, operating_instructions, created_at, updated_at)
      VALUES (@id, @name, @is_active, @operating_instructions, @created_at, @updated_at)
    `);

    try {
      stmt.run({
        id: deck.id,
        name: deck.name,
        is_active: deck.isActive ? 1 : 0,
        operating_instructions: deck.operatingInstructions,
        created_at: deck.createdAt,
        updated_at: deck.updatedAt,
      });
    } catch (error) {
      this.throwIfUniqueConstraint(error, 'deck', 'name');
    }

    return deck;
  }

  private hydrateDecks(rows: any[]): Deck[] {
    if (rows.length === 0) {
      return [];
    }

    const deckIds = rows.map((row) => row.id as string);
    const servicesByDeck = this.loadServicesForDecks(deckIds);
    const credentialsByDeck = this.loadCredentialsForDecks(deckIds);
    const playbooksByDeck = this.loadPlaybooksForDecks(deckIds);

    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      isActive: Boolean(row.is_active),
      operatingInstructions: row.operating_instructions ?? '',
      services: servicesByDeck.get(row.id) ?? [],
      credentials: credentialsByDeck.get(row.id) ?? [],
      playbooks: playbooksByDeck.get(row.id) ?? [],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  private loadServicesForDecks(deckIds: string[]): Map<string, Service[]> {
    const result = new Map<string, Service[]>();
    if (deckIds.length === 0) {
      return result;
    }

    const placeholders = deckIds.map(() => '?').join(', ');
    const rows = this.db.prepare(`
      SELECT ds.deck_id, s.*
      FROM deck_services ds
      INNER JOIN services s ON s.id = ds.service_id
      WHERE ds.deck_id IN (${placeholders})
      ORDER BY ds.deck_id ASC, ds.position ASC
    `).all(...deckIds) as any[];

    for (const row of rows) {
      const deckId = row.deck_id as string;
      const services = result.get(deckId) ?? [];
      services.push(this.mapServiceRow(row));
      result.set(deckId, services);
    }

    return result;
  }

  private loadCredentialsForDecks(deckIds: string[]): Map<string, Credential[]> {
    const result = new Map<string, Credential[]>();
    if (deckIds.length === 0) {
      return result;
    }

    const placeholders = deckIds.map(() => '?').join(', ');
    const rows = this.db.prepare(`
      SELECT dc.deck_id, c.*
      FROM deck_credentials dc
      INNER JOIN credentials c ON c.id = dc.credential_id
      WHERE dc.deck_id IN (${placeholders})
      ORDER BY dc.deck_id ASC, dc.position ASC
    `).all(...deckIds) as any[];

    for (const row of rows) {
      const deckId = row.deck_id as string;
      const credentials = result.get(deckId) ?? [];
      credentials.push(this.mapCredentialRow(row));
      result.set(deckId, credentials);
    }

    return result;
  }

  private loadPlaybooksForDecks(deckIds: string[]): Map<string, Playbook[]> {
    const result = new Map<string, Playbook[]>();
    if (deckIds.length === 0) {
      return result;
    }

    const placeholders = deckIds.map(() => '?').join(', ');
    const rows = this.db.prepare(`
      SELECT dp.deck_id, p.*
      FROM deck_playbooks dp
      INNER JOIN playbooks p ON p.id = dp.playbook_id
      WHERE dp.deck_id IN (${placeholders})
      ORDER BY dp.deck_id ASC, dp.position ASC
    `).all(...deckIds) as any[];

    for (const row of rows) {
      const deckId = row.deck_id as string;
      const playbooks = result.get(deckId) ?? [];
      playbooks.push(this.mapPlaybookRow(row));
      result.set(deckId, playbooks);
    }

    return result;
  }

  async getDeck(id: string): Promise<Deck | null> {
    const row = this.db.prepare('SELECT * FROM decks WHERE id = ?').get(id) as any;
    if (!row) {
      return null;
    }

    return this.hydrateDecks([row])[0];
  }

  /** Existence check without hydrating services/credentials/playbooks. */
  async hasDeck(id: string): Promise<boolean> {
    const row = this.db.prepare('SELECT 1 AS ok FROM decks WHERE id = ?').get(id) as
      | { ok: number }
      | undefined;
    return row !== undefined;
  }

  async getAllDecks(): Promise<Deck[]> {
    const rows = this.db.prepare('SELECT * FROM decks ORDER BY created_at DESC').all() as any[];
    return this.hydrateDecks(rows);
  }

  async getActiveDeck(): Promise<Deck | null> {
    const row = this.db.prepare('SELECT * FROM decks WHERE is_active = 1 LIMIT 1').get() as any;
    if (!row) {
      return null;
    }

    return this.hydrateDecks([row])[0];
  }

  async updateDeck(id: string, input: UpdateDeckInput): Promise<Deck | null> {
    const existing = await this.getDeck(id);
    if (!existing) return null;

    const updated: Deck = {
      ...existing,
      ...input,
      operatingInstructions:
        input.operatingInstructions !== undefined
          ? normalizeOperatingInstructions(input.operatingInstructions)
          : existing.operatingInstructions,
      updatedAt: new Date().toISOString(),
    };

    const stmt = this.db.prepare(`
      UPDATE decks SET
        name = @name, is_active = @is_active,
        operating_instructions = @operating_instructions,
        updated_at = @updated_at
      WHERE id = @id
    `);

    try {
      stmt.run({
        id: updated.id,
        name: updated.name,
        is_active: updated.isActive ? 1 : 0,
        operating_instructions: updated.operatingInstructions,
        updated_at: updated.updatedAt,
      });
    } catch (error) {
      this.throwIfUniqueConstraint(error, 'deck', 'name');
    }

    return updated;
  }

  async deleteDeck(id: string): Promise<boolean> {
    const stmt = this.db.prepare('DELETE FROM decks WHERE id = ?');
    const result = stmt.run(id);
    return result.changes > 0;
  }

  async setActiveDeck(id: string): Promise<void> {
    // First, deactivate all decks
    this.db.prepare('UPDATE decks SET is_active = 0').run();
    
    // Then activate the specified deck
    this.db.prepare('UPDATE decks SET is_active = 1 WHERE id = ?').run(id);
  }

  // Deck services operations
  async getDeckServices(deckId: string): Promise<DeckService[]> {
    const stmt = this.db.prepare(`
      SELECT deck_id, service_id, position FROM deck_services
      WHERE deck_id = ?
      ORDER BY position ASC
    `);
    
    const rows = stmt.all(deckId) as any[];
    return rows.map(row => ({
      deckId: row.deck_id,
      serviceId: row.service_id,
      position: row.position,
    }));
  }

  async addServiceToDeck(input: AddServiceToDeckInput): Promise<void> {
    // Get the next position
    const positionStmt = this.db.prepare(`
      SELECT COALESCE(MAX(position), -1) + 1 as next_position
      FROM deck_services WHERE deck_id = ?
    `);
    const positionResult = positionStmt.get(input.deckId) as any;
    const position = input.position ?? positionResult.next_position;

    const stmt = this.db.prepare(`
      INSERT INTO deck_services (deck_id, service_id, position)
      VALUES (@deck_id, @service_id, @position)
    `);

    stmt.run({
      deck_id: input.deckId,
      service_id: input.serviceId,
      position,
    });
  }

  async removeServiceFromDeck(input: RemoveServiceFromDeckInput): Promise<void> {
    const stmt = this.db.prepare(`
      DELETE FROM deck_services 
      WHERE deck_id = @deck_id AND service_id = @service_id
    `);

    stmt.run({
      deck_id: input.deckId,
      service_id: input.serviceId,
    });
  }

  async reorderDeckServices(input: ReorderDeckServicesInput): Promise<void> {
    const transaction = this.db.transaction(() => {
      // Remove all services from the deck
      this.db.prepare('DELETE FROM deck_services WHERE deck_id = ?').run(input.deckId);
      
      // Add them back in the new order
      const insertStmt = this.db.prepare(`
        INSERT INTO deck_services (deck_id, service_id, position)
        VALUES (@deck_id, @service_id, @position)
      `);
      
      input.serviceIds.forEach((serviceId, index) => {
        insertStmt.run({
          deck_id: input.deckId,
          service_id: serviceId,
          position: index,
        });
      });
    });

    transaction();
  }

  async clearDeckServices(deckId: string): Promise<void> {
    const stmt = this.db.prepare('DELETE FROM deck_services WHERE deck_id = ?');
    stmt.run(deckId);
  }

  // Credential operations
  async createCredential(input: Omit<Credential, 'createdAt' | 'updatedAt'>): Promise<Credential> {
    const now = new Date().toISOString();
    const credential: Credential = {
      ...input,
      createdAt: now,
      updatedAt: now,
    };

    const stmt = this.db.prepare(`
      INSERT INTO credentials (
        id, label, scheme, header_name, env_name, keychain_account, tags, docs_url, icon_url, created_at, updated_at
      ) VALUES (
        @id, @label, @scheme, @header_name, @env_name, @keychain_account, @tags, @docs_url, @icon_url, @created_at, @updated_at
      )
    `);

    try {
      stmt.run({
        id: credential.id,
        label: credential.label,
        scheme: credential.scheme,
        header_name: credential.headerName ?? null,
        env_name: credential.envName,
        keychain_account: credential.keychainAccount,
        tags: JSON.stringify(credential.tags ?? []),
        docs_url: credential.docsUrl ?? null,
        icon_url: credential.iconUrl ?? null,
        created_at: credential.createdAt,
        updated_at: credential.updatedAt,
      });
    } catch (error) {
      this.throwIfUniqueConstraint(error, 'credential', 'label or id');
    }

    return credential;
  }

  async getCredential(id: string): Promise<Credential | null> {
    const stmt = this.db.prepare('SELECT * FROM credentials WHERE id = ?');
    const row = stmt.get(id) as any;
    if (!row) {
      return null;
    }
    return this.mapCredentialRow(row);
  }

  async getAllCredentials(): Promise<Credential[]> {
    const stmt = this.db.prepare('SELECT * FROM credentials ORDER BY created_at DESC');
    const rows = stmt.all() as any[];
    return rows.map((row) => this.mapCredentialRow(row));
  }

  async updateCredential(id: string, input: Partial<Credential>): Promise<Credential | null> {
    const existing = await this.getCredential(id);
    if (!existing) {
      return null;
    }

    const updated: Credential = {
      ...existing,
      ...input,
      id: existing.id,
      updatedAt: new Date().toISOString(),
    };

    const stmt = this.db.prepare(`
      UPDATE credentials SET
        label = @label,
        scheme = @scheme,
        header_name = @header_name,
        env_name = @env_name,
        keychain_account = @keychain_account,
        tags = @tags,
        docs_url = @docs_url,
        icon_url = @icon_url,
        updated_at = @updated_at
      WHERE id = @id
    `);

    stmt.run({
      id: updated.id,
      label: updated.label,
      scheme: updated.scheme,
      header_name: updated.headerName ?? null,
      env_name: updated.envName,
      keychain_account: updated.keychainAccount,
      tags: JSON.stringify(updated.tags ?? []),
      docs_url: updated.docsUrl ?? null,
      icon_url: updated.iconUrl ?? null,
      updated_at: updated.updatedAt,
    });

    return updated;
  }

  async touchCredential(id: string): Promise<void> {
    this.db.prepare('UPDATE credentials SET updated_at = ? WHERE id = ?').run(
      new Date().toISOString(),
      id,
    );
  }

  async deleteCredential(id: string): Promise<boolean> {
    const stmt = this.db.prepare('DELETE FROM credentials WHERE id = ?');
    const result = stmt.run(id);
    return result.changes > 0;
  }

  async getDeckCredentials(deckId: string): Promise<DeckCredential[]> {
    const stmt = this.db.prepare(`
      SELECT deck_id, credential_id, position FROM deck_credentials
      WHERE deck_id = ?
      ORDER BY position ASC
    `);

    const rows = stmt.all(deckId) as any[];
    return rows.map((row) => ({
      deckId: row.deck_id,
      credentialId: row.credential_id,
      position: row.position,
    }));
  }

  async addCredentialToDeck(input: AddCredentialToDeckInput): Promise<void> {
    const positionStmt = this.db.prepare(`
      SELECT COALESCE(MAX(position), -1) + 1 as next_position
      FROM deck_credentials WHERE deck_id = ?
    `);
    const positionResult = positionStmt.get(input.deckId) as any;
    const position = input.position ?? positionResult.next_position;

    const stmt = this.db.prepare(`
      INSERT INTO deck_credentials (deck_id, credential_id, position)
      VALUES (@deck_id, @credential_id, @position)
    `);

    stmt.run({
      deck_id: input.deckId,
      credential_id: input.credentialId,
      position,
    });
  }

  async removeCredentialFromDeck(input: RemoveCredentialFromDeckInput): Promise<void> {
    const stmt = this.db.prepare(`
      DELETE FROM deck_credentials
      WHERE deck_id = @deck_id AND credential_id = @credential_id
    `);

    stmt.run({
      deck_id: input.deckId,
      credential_id: input.credentialId,
    });
  }

  async createExecRun(input: {
    deckId?: string;
    manifestPath?: string;
    command: string;
    credentialIds: string[];
    exitCode?: number;
    startedAt: string;
    finishedAt?: string;
  }): Promise<ExecRun> {
    const execRun: ExecRun = {
      id: generateId(),
      deckId: input.deckId,
      manifestPath: input.manifestPath,
      command: input.command,
      credentialIds: input.credentialIds,
      exitCode: input.exitCode,
      startedAt: input.startedAt,
      finishedAt: input.finishedAt,
    };

    const insertRun = this.db.prepare(`
      INSERT INTO exec_runs (
        id, deck_id, manifest_path, command, exit_code, started_at, finished_at
      ) VALUES (
        @id, @deck_id, @manifest_path, @command, @exit_code, @started_at, @finished_at
      )
    `);

    const insertCredential = this.db.prepare(`
      INSERT INTO exec_run_credentials (exec_run_id, credential_id)
      VALUES (@exec_run_id, @credential_id)
    `);

    // NOT-292: credential-backed exec runs count as credential use. Only
    // credential ids are recorded — never command contents or secrets.
    // Recorded inside the same transaction so a committed exec run always
    // has its usage events and vice versa.
    const execSuccess =
      input.exitCode === undefined ? null : input.exitCode === 0;
    const execOccurredAt = input.finishedAt ?? input.startedAt;
    const insertUsageEvent = this.db.prepare(`
      INSERT INTO card_usage_events (
        id, card_type, card_id, deck_id, action, success, source, session_id, correlation_id, created_at
      ) VALUES (
        @id, @card_type, @card_id, @deck_id, @action, @success, @source, @session_id, @correlation_id, @created_at
      )
    `);

    const transaction = this.db.transaction(() => {
      insertRun.run({
        id: execRun.id,
        deck_id: execRun.deckId ?? null,
        manifest_path: execRun.manifestPath ?? null,
        command: execRun.command,
        exit_code: execRun.exitCode ?? null,
        started_at: execRun.startedAt,
        finished_at: execRun.finishedAt ?? null,
      });

      for (const credentialId of input.credentialIds) {
        insertCredential.run({
          exec_run_id: execRun.id,
          credential_id: credentialId,
        });
      }

      for (const credentialId of input.credentialIds) {
        insertUsageEvent.run({
          id: generateId(),
          card_type: 'credential',
          card_id: credentialId,
          deck_id: execRun.deckId ?? null,
          action: 'exec_run',
          success: execSuccess === null ? null : execSuccess ? 1 : 0,
          source: 'exec',
          session_id: null,
          // Local exec runs have no launch-session context (NOT-304).
          correlation_id: null,
          created_at: execOccurredAt,
        });
      }
      if (input.credentialIds.length > 0) {
        this.ensureUsageObservationStart('credential', execOccurredAt);
      }
    });

    transaction();

    return execRun;
  }

  private mapPlaybookRow(row: any): Playbook {
    return {
      id: row.id,
      title: row.title,
      body: row.body ?? '',
      triggers: row.triggers ? JSON.parse(row.triggers) : [],
      dependsOnCredentialIds: row.depends_on_credentials
        ? JSON.parse(row.depends_on_credentials)
        : [],
      dependsOnServiceIds: row.depends_on_services ? JSON.parse(row.depends_on_services) : [],
      exec: row.exec_command ?? undefined,
      skill: row.skill_path ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async createPlaybook(input: CreatePlaybookInput & { id: string }): Promise<Playbook> {
    const now = new Date().toISOString();
    const playbook: Playbook = {
      id: input.id,
      title: input.title,
      body: input.body ?? '',
      triggers: input.triggers ?? [],
      dependsOnCredentialIds: input.dependsOnCredentialIds ?? [],
      dependsOnServiceIds: input.dependsOnServiceIds ?? [],
      exec: input.exec,
      skill: input.skill,
      createdAt: now,
      updatedAt: now,
    };

    const stmt = this.db.prepare(`
      INSERT INTO playbooks (
        id, title, body, triggers, depends_on_credentials, depends_on_services,
        exec_command, skill_path, created_at, updated_at
      ) VALUES (
        @id, @title, @body, @triggers, @depends_on_credentials, @depends_on_services,
        @exec_command, @skill_path, @created_at, @updated_at
      )
    `);

    try {
      stmt.run({
        id: playbook.id,
        title: playbook.title,
        body: playbook.body,
        triggers: JSON.stringify(playbook.triggers),
        depends_on_credentials: JSON.stringify(playbook.dependsOnCredentialIds),
        depends_on_services: JSON.stringify(playbook.dependsOnServiceIds),
        exec_command: playbook.exec ?? null,
        skill_path: playbook.skill ?? null,
        created_at: playbook.createdAt,
        updated_at: playbook.updatedAt,
      });
    } catch (error) {
      this.throwIfUniqueConstraint(error, 'playbook', 'title or id');
    }

    return playbook;
  }

  async getPlaybook(id: string): Promise<Playbook | null> {
    const row = this.db.prepare('SELECT * FROM playbooks WHERE id = ?').get(id) as any;
    return row ? this.mapPlaybookRow(row) : null;
  }

  async getAllPlaybooks(): Promise<Playbook[]> {
    const rows = this.db.prepare('SELECT * FROM playbooks ORDER BY created_at DESC').all() as any[];
    return rows.map((row) => this.mapPlaybookRow(row));
  }

  async updatePlaybook(id: string, input: UpdatePlaybookInput): Promise<Playbook | null> {
    const existing = await this.getPlaybook(id);
    if (!existing) {
      return null;
    }

    const updated: Playbook = {
      ...existing,
      ...input,
      updatedAt: new Date().toISOString(),
    };

    this.db.prepare(`
      UPDATE playbooks SET
        title = @title,
        body = @body,
        triggers = @triggers,
        depends_on_credentials = @depends_on_credentials,
        depends_on_services = @depends_on_services,
        exec_command = @exec_command,
        skill_path = @skill_path,
        updated_at = @updated_at
      WHERE id = @id
    `).run({
      id: updated.id,
      title: updated.title,
      body: updated.body,
      triggers: JSON.stringify(updated.triggers),
      depends_on_credentials: JSON.stringify(updated.dependsOnCredentialIds),
      depends_on_services: JSON.stringify(updated.dependsOnServiceIds),
      exec_command: updated.exec ?? null,
      skill_path: updated.skill ?? null,
      updated_at: updated.updatedAt,
    });

    return updated;
  }

  async deletePlaybook(id: string): Promise<boolean> {
    const result = this.db.prepare('DELETE FROM playbooks WHERE id = ?').run(id);
    return result.changes > 0;
  }

  async getPlaybooksDependingOnCredential(credentialId: string): Promise<Playbook[]> {
    return (await this.getAllPlaybooks()).filter((playbook) =>
      playbook.dependsOnCredentialIds.includes(credentialId),
    );
  }

  async getPlaybooksDependingOnService(serviceId: string): Promise<Playbook[]> {
    return (await this.getAllPlaybooks()).filter((playbook) =>
      playbook.dependsOnServiceIds.includes(serviceId),
    );
  }

  async getDeckPlaybooksForDeck(deckId: string): Promise<Playbook[]> {
    return this.loadPlaybooksForDecks([deckId]).get(deckId) ?? [];
  }

  async addPlaybookToDeck(input: AddPlaybookToDeckInput): Promise<void> {
    const positionResult = this.db.prepare(`
      SELECT COALESCE(MAX(position), -1) + 1 as next_position
      FROM deck_playbooks WHERE deck_id = ?
    `).get(input.deckId) as any;

    const position = input.position ?? positionResult.next_position;

    this.db.prepare(`
      INSERT INTO deck_playbooks (deck_id, playbook_id, position)
      VALUES (@deck_id, @playbook_id, @position)
    `).run({
      deck_id: input.deckId,
      playbook_id: input.playbookId,
      position,
    });
  }

  async removePlaybookFromDeck(input: RemovePlaybookFromDeckInput): Promise<void> {
    this.db.prepare(`
      DELETE FROM deck_playbooks
      WHERE deck_id = @deck_id AND playbook_id = @playbook_id
    `).run({
      deck_id: input.deckId,
      playbook_id: input.playbookId,
    });
  }

  async getDeckPlaybooks(deckId: string): Promise<DeckPlaybook[]> {
    const rows = this.db.prepare(`
      SELECT deck_id, playbook_id, position FROM deck_playbooks
      WHERE deck_id = ?
      ORDER BY position ASC
    `).all(deckId) as any[];

    return rows.map((row) => ({
      deckId: row.deck_id,
      playbookId: row.playbook_id,
      position: row.position,
    }));
  }

  async listDeckNamesForPlaybook(playbookId: string): Promise<string[]> {
    const rows = this.db.prepare(`
      SELECT d.name
      FROM deck_playbooks dp
      JOIN decks d ON d.id = dp.deck_id
      WHERE dp.playbook_id = ?
      ORDER BY d.name ASC
    `).all(playbookId) as Array<{ name: string }>;

    return rows.map((row) => row.name);
  }

  async upsertDeckWorkspace(workspaceRoot: string, deckId: string): Promise<void> {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO deck_workspaces (workspace_root, deck_id, last_bound_at)
      VALUES (@workspace_root, @deck_id, @last_bound_at)
      ON CONFLICT(workspace_root, deck_id) DO UPDATE SET
        last_bound_at = excluded.last_bound_at
    `).run({
      workspace_root: workspaceRoot,
      deck_id: deckId,
      last_bound_at: now,
    });
  }

  /**
   * NOT-296: latest saved deck assignment for a workspace root (stub-sync
   * registry). Used only when no live MCP session matches, so the status
   * line can label the saved deck as a workspace default instead of
   * implying it is the current session deck.
   */
  async getLatestDeckIdForWorkspace(workspaceRoot: string): Promise<string | null> {
    const row = this.db.prepare(`
      SELECT deck_id
      FROM deck_workspaces
      WHERE workspace_root = ?
      ORDER BY last_bound_at DESC
      LIMIT 1
    `).get(workspaceRoot) as { deck_id: string } | undefined;
    return row?.deck_id ?? null;
  }

  async listDeckWorkspaces(deckId: string): Promise<Array<{ workspaceRoot: string; lastBoundAt: string }>> {
    const rows = this.db.prepare(`
      SELECT workspace_root, last_bound_at
      FROM deck_workspaces
      WHERE deck_id = ?
      ORDER BY last_bound_at DESC
    `).all(deckId) as Array<{ workspace_root: string; last_bound_at: string }>;

    return rows.map((row) => ({
      workspaceRoot: row.workspace_root,
      lastBoundAt: row.last_bound_at,
    }));
  }

  async removeDeckWorkspace(workspaceRoot: string, deckId: string): Promise<void> {
    this.db.prepare(`
      DELETE FROM deck_workspaces
      WHERE workspace_root = ? AND deck_id = ?
    `).run(workspaceRoot, deckId);
  }

  async listDeckIdsForPlaybook(playbookId: string): Promise<string[]> {
    const rows = this.db.prepare(`
      SELECT deck_id
      FROM deck_playbooks
      WHERE playbook_id = ?
    `).all(playbookId) as Array<{ deck_id: string }>;
    return rows.map((row) => row.deck_id);
  }

  async listDeckIdsForService(serviceId: string): Promise<string[]> {
    const rows = this.db.prepare(`
      SELECT deck_id
      FROM deck_services
      WHERE service_id = ?
    `).all(serviceId) as Array<{ deck_id: string }>;
    return rows.map((row) => row.deck_id);
  }

  async listDeckIdsForCredential(credentialId: string): Promise<string[]> {
    const rows = this.db.prepare(`
      SELECT deck_id
      FROM deck_credentials
      WHERE credential_id = ?
    `).all(credentialId) as Array<{ deck_id: string }>;
    return rows.map((row) => row.deck_id);
  }

  private mapPlaybookPatchRow(row: any): PlaybookPatch {
    return {
      id: row.id,
      kind: row.kind,
      playbookId: row.playbook_id ?? null,
      opsJson: row.ops_json,
      rationale: row.rationale,
      source: row.source,
      sourceRef: row.source_ref ?? null,
      evidenceJson: row.evidence_json ?? null,
      conflictsJson: row.conflicts_json ?? null,
      status: row.status,
      rejectionReason: row.rejection_reason ?? null,
      baseVersionId: row.base_version_id ?? null,
      supersededBy: row.superseded_by ?? null,
      createdAt: row.created_at,
      resolvedAt: row.resolved_at ?? null,
    };
  }

  async createPlaybookPatch(input: {
    id: string;
    kind: PlaybookPatch['kind'];
    playbookId: string | null;
    opsJson: string;
    rationale: string;
    source: PlaybookPatch['source'];
    sourceRef: string | null;
    evidenceJson: string | null;
    conflictsJson?: string | null;
    /** Version snapshot the patch was proposed against; persisted for skill-interop round-trips. */
    baseVersionId?: string | null;
    /** Preserved on skill-interop restore so review ordering survives a round-trip. */
    createdAt?: string;
  }): Promise<PlaybookPatch> {
    const now = input.createdAt ?? new Date().toISOString();
    this.db.prepare(`
      INSERT INTO playbook_patches (
        id, kind, playbook_id, ops_json, rationale, source, source_ref,
        evidence_json, conflicts_json, base_version_id, status, created_at
      ) VALUES (
        @id, @kind, @playbook_id, @ops_json, @rationale, @source, @source_ref,
        @evidence_json, @conflicts_json, @base_version_id, 'proposed', @created_at
      )
    `).run({
      id: input.id,
      kind: input.kind,
      playbook_id: input.playbookId,
      ops_json: input.opsJson,
      rationale: input.rationale,
      source: input.source,
      source_ref: input.sourceRef,
      evidence_json: input.evidenceJson,
      conflicts_json: input.conflictsJson ?? null,
      base_version_id: input.baseVersionId ?? null,
      created_at: now,
    });
    return (await this.getPlaybookPatch(input.id))!;
  }

  async getPlaybookPatch(id: string): Promise<PlaybookPatch | null> {
    const row = this.db.prepare('SELECT * FROM playbook_patches WHERE id = ?').get(id) as any;
    return row ? this.mapPlaybookPatchRow(row) : null;
  }

  async listPlaybookPatches(status?: PlaybookPatch['status']): Promise<PlaybookPatch[]> {
    const rows = status
      ? (this.db
          .prepare('SELECT * FROM playbook_patches WHERE status = ? ORDER BY created_at DESC')
          .all(status) as any[])
      : (this.db.prepare('SELECT * FROM playbook_patches ORDER BY created_at DESC').all() as any[]);
    return rows.map((row) => this.mapPlaybookPatchRow(row));
  }

  async updatePlaybookPatchStatus(
    id: string,
    status: PlaybookPatch['status'],
    rejectionReason: string | null = null,
  ): Promise<PlaybookPatch | null> {
    const resolvedAt =
      status === 'proposed' ? null : new Date().toISOString();
    const result = this.db.prepare(`
      UPDATE playbook_patches SET
        status = @status,
        rejection_reason = @rejection_reason,
        resolved_at = @resolved_at
      WHERE id = @id
    `).run({
      id,
      status,
      rejection_reason: rejectionReason,
      resolved_at: resolvedAt,
    });
    if (result.changes === 0) return null;
    return this.getPlaybookPatch(id);
  }

  async markPlaybookPatchSuperseded(
    id: string,
    successorId: string,
  ): Promise<PlaybookPatch | null> {
    const resolvedAt = new Date().toISOString();
    const result = this.db
      .prepare(
        `UPDATE playbook_patches SET
          status = 'superseded',
          superseded_by = @superseded_by,
          resolved_at = @resolved_at
         WHERE id = @id AND status = 'proposed'`,
      )
      .run({
        id,
        superseded_by: successorId,
        resolved_at: resolvedAt,
      });
    if (result.changes === 0) return null;
    return this.getPlaybookPatch(id);
  }

  async listProposedPatchesForPlaybook(playbookId: string): Promise<PlaybookPatch[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM playbook_patches
         WHERE playbook_id = ? AND status = 'proposed'
         ORDER BY created_at DESC`,
      )
      .all(playbookId) as any[];
    return rows.map((row) => this.mapPlaybookPatchRow(row));
  }

  /** Move open signals from one patch to another (supersede); keep status open. */
  async relinkSignalsForPatch(fromPatchId: string, toPatchId: string): Promise<number> {
    const result = this.db
      .prepare(
        `UPDATE feedback_signals
         SET linked_patch_id = @to_patch_id
         WHERE linked_patch_id = @from_patch_id AND status = 'open'`,
      )
      .run({ from_patch_id: fromPatchId, to_patch_id: toPatchId });
    return result.changes;
  }

  async createPlaybookVersion(input: {
    id: string;
    playbookId: string;
    title: string;
    body: string;
    triggers: string[];
    patchId: string | null;
    actor: PlaybookVersion['actor'];
    /** Preserved on skill-interop restore so version history order survives a round-trip. */
    createdAt?: string;
  }): Promise<PlaybookVersion> {
    const now = input.createdAt ?? new Date().toISOString();
    this.db.prepare(`
      INSERT INTO playbook_versions (
        id, playbook_id, title, body, triggers, patch_id, actor, created_at
      ) VALUES (
        @id, @playbook_id, @title, @body, @triggers, @patch_id, @actor, @created_at
      )
    `).run({
      id: input.id,
      playbook_id: input.playbookId,
      title: input.title,
      body: input.body,
      triggers: JSON.stringify(input.triggers),
      patch_id: input.patchId,
      actor: input.actor,
      created_at: now,
    });
    return {
      id: input.id,
      playbookId: input.playbookId,
      title: input.title,
      body: input.body,
      triggers: input.triggers,
      patchId: input.patchId,
      actor: input.actor,
      createdAt: now,
    };
  }

  async listPlaybookVersions(playbookId: string): Promise<PlaybookVersion[]> {
    // rowid tiebreak: versions sharing a createdAt (bulk snapshot/restore)
    // keep insertion order, so the most recently recorded snapshot is first.
    const rows = this.db
      .prepare('SELECT * FROM playbook_versions WHERE playbook_id = ? ORDER BY created_at DESC, rowid DESC')
      .all(playbookId) as any[];
    return rows.map((row) => DatabaseManager.mapPlaybookVersionRow(row));
  }

  /** One stored version snapshot by id (NOT-537); null when unknown. */
  async getPlaybookVersion(versionId: string): Promise<PlaybookVersion | null> {
    const row = this.db.prepare('SELECT * FROM playbook_versions WHERE id = ?').get(versionId) as
      | any
      | undefined;
    return row ? DatabaseManager.mapPlaybookVersionRow(row) : null;
  }

  private static mapPlaybookVersionRow(row: any): PlaybookVersion {
    return {
      id: row.id,
      playbookId: row.playbook_id,
      title: row.title,
      body: row.body,
      triggers: row.triggers ? JSON.parse(row.triggers) : [],
      patchId: row.patch_id ?? null,
      actor: row.actor,
      createdAt: row.created_at,
    };
  }

  private static readonly CARD_USAGE_CARD_TYPES: readonly string[] = [
    'service',
    'credential',
    'playbook',
  ];

  private static usageObservationKey(cardType: string): string {
    return `card_usage_observed_from:${cardType}`;
  }

  /**
   * Mark the moment usage tracking began for every card type, so a fully
   * observed zero-use window (timestamp set, no events) stays
   * distinguishable from a store that predates tracking. INSERT OR IGNORE
   * keeps the earliest start across restarts and upgrades.
   */
  private seedUsageObservationStarts(): void {
    const now = new Date().toISOString();
    const stmt = this.db.prepare('INSERT OR IGNORE INTO store_meta (key, value) VALUES (?, ?)');
    for (const cardType of DatabaseManager.CARD_USAGE_CARD_TYPES) {
      stmt.run(DatabaseManager.usageObservationKey(cardType), now);
    }
  }

  /**
   * Observation start for a card type: when tracking began. A timestamp with
   * no events in the window is a fully observed zero-use window; null only
   * means the store predates usage tracking. Lets downstream classification
   * distinguish "no evidence yet" (null) from observed zero use.
   */
  async getUsageObservationStart(cardType: CardUsageCardType): Promise<string | null> {
    return this.getStoreMeta(DatabaseManager.usageObservationKey(cardType));
  }

  async getUsageObservationStarts(): Promise<Record<CardUsageCardType, string | null>> {
    return {
      service: await this.getUsageObservationStart('service'),
      credential: await this.getUsageObservationStart('credential'),
      playbook: await this.getUsageObservationStart('playbook'),
    };
  }

  private ensureUsageObservationStart(cardType: CardUsageCardType, at: string): void {
    this.db
      .prepare('INSERT OR IGNORE INTO store_meta (key, value) VALUES (?, ?)')
      .run(DatabaseManager.usageObservationKey(cardType), at);
  }

  private mapCardUsageEventRow(row: any): CardUsageEvent {
    return {
      id: row.id,
      cardType: row.card_type as CardUsageCardType,
      cardId: row.card_id,
      deckId: row.deck_id ?? null,
      action: row.action,
      success: row.success === null || row.success === undefined ? null : row.success === 1,
      source: row.source,
      sessionId: row.session_id ?? null,
      correlationId: row.correlation_id ?? null,
      createdAt: row.created_at,
    };
  }

  async recordCardUsageEvent(input: {
    id?: string;
    cardType: CardUsageCardType;
    cardId: string;
    deckId?: string | null;
    action: string;
    success?: boolean | null;
    source: string;
    sessionId?: string | null;
    /** Opaque run-correlation id (NOT-304). Invalid values are dropped, never coerced. */
    correlationId?: string | null;
    occurredAt?: string;
  }): Promise<CardUsageEvent> {
    if (!DatabaseManager.CARD_USAGE_CARD_TYPES.includes(input.cardType)) {
      throw new Error(`Unknown card usage card type: ${input.cardType}`);
    }
    const event: CardUsageEvent = {
      id: input.id ?? generateId(),
      cardType: input.cardType,
      cardId: input.cardId,
      deckId: input.deckId ?? null,
      action: input.action,
      success: input.success ?? null,
      source: input.source,
      // Never persist the raw runtime-session bearer — only its one-way hash.
      sessionId: hashCardUsageSessionId(input.sessionId ?? null),
      // Observability metadata only. normalizeCorrelationId drops anything
      // that is not a UUID or strict bounded token — task text, repo paths,
      // titles, and prompts can never be persisted here.
      correlationId: normalizeCorrelationId(input.correlationId ?? null),
      createdAt: input.occurredAt ?? new Date().toISOString(),
    };
    this.db.prepare(`
      INSERT INTO card_usage_events (
        id, card_type, card_id, deck_id, action, success, source, session_id, correlation_id, created_at
      ) VALUES (
        @id, @card_type, @card_id, @deck_id, @action, @success, @source, @session_id, @correlation_id, @created_at
      )
    `).run({
      id: event.id,
      card_type: event.cardType,
      card_id: event.cardId,
      deck_id: event.deckId,
      action: event.action,
      success: event.success === null ? null : event.success ? 1 : 0,
      source: event.source,
      session_id: event.sessionId,
      correlation_id: event.correlationId,
      created_at: event.createdAt,
    });
    this.ensureUsageObservationStart(event.cardType, event.createdAt);
    return event;
  }

  static encodeCardUsageCursor(createdAt: string, id: string): string {
    return Buffer.from(JSON.stringify({ c: createdAt, i: id }), 'utf8').toString('base64url');
  }

  static decodeCardUsageCursor(cursor: string): { createdAt: string; id: string } {
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    } catch {
      throw new Error('Invalid cursor');
    }
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof (parsed as { c?: unknown }).c !== 'string' ||
      typeof (parsed as { i?: unknown }).i !== 'string' ||
      Number.isNaN(Date.parse((parsed as { c: string }).c))
    ) {
      throw new Error('Invalid cursor');
    }
    return {
      createdAt: (parsed as { c: string }).c,
      id: (parsed as { i: string }).i,
    };
  }

  /**
   * Chronological, cursor-paginated raw usage events. Ordering is
   * deterministic: (created_at ASC, id ASC). Both bounds are inclusive.
   * Optional exact-match filters narrow the stream without disturbing
   * cursor stability: the cursor still pages (created_at ASC, id ASC)
   * within the filtered set.
   */
  async listCardUsageEvents(input: {
    from: string;
    to: string;
    cursor?: string | null;
    limit: number;
    /** NOT-304: exact opaque run-correlation id, or undefined for all. */
    correlationId?: string | null;
    /** Bound-deck scope for the coordinator read path, or undefined for all. */
    deckId?: string | null;
  }): Promise<{ events: CardUsageEvent[]; nextCursor: string | null }> {
    let after: { createdAt: string; id: string } | null = null;
    if (input.cursor) {
      after = DatabaseManager.decodeCardUsageCursor(input.cursor);
    }
    if (input.correlationId !== undefined && input.correlationId !== null) {
      if (!normalizeCorrelationId(input.correlationId)) {
        throw new Error('Invalid correlationId');
      }
    }
    const rows = this.db.prepare(`
      SELECT * FROM card_usage_events
      WHERE created_at >= @from
        AND created_at <= @to
        AND (@correlation_id IS NULL OR correlation_id = @correlation_id)
        AND (@deck_id IS NULL OR deck_id = @deck_id)
        AND (
          @after_created_at IS NULL
          OR created_at > @after_created_at
          OR (created_at = @after_created_at AND id > @after_id)
        )
      ORDER BY created_at ASC, id ASC
      LIMIT @limit
    `).all({
      from: input.from,
      to: input.to,
      correlation_id: input.correlationId ?? null,
      deck_id: input.deckId ?? null,
      after_created_at: after?.createdAt ?? null,
      after_id: after?.id ?? null,
      limit: input.limit + 1,
    }) as any[];
    const page = rows.slice(0, input.limit);
    const events = page.map((row) => this.mapCardUsageEventRow(row));
    const nextCursor =
      rows.length > input.limit && events.length > 0
        ? DatabaseManager.encodeCardUsageCursor(
            events[events.length - 1].createdAt,
            events[events.length - 1].id,
          )
        : null;
    return { events, nextCursor };
  }

  /**
   * Successful usage per card in `[windowStart, windowEnd)`. Only
   * `success = 1` events count; failures, unknowns, and out-of-window
   * events are ignored. Cards without in-window successes are absent.
   */
  async getSuccessfulCardUsageSummary(input: {
    windowStart: string;
    windowEnd: string;
  }): Promise<
    Array<{
      cardType: CardUsageCardType;
      cardId: string;
      usageCount: number;
      lastUsedAt: string;
    }>
  > {
    const rows = this.db.prepare(`
      SELECT card_type, card_id, COUNT(*) AS usage_count, MAX(created_at) AS last_used_at
      FROM card_usage_events
      WHERE success = 1
        AND created_at >= @windowStart
        AND created_at < @windowEnd
      GROUP BY card_type, card_id
    `).all({
      windowStart: input.windowStart,
      windowEnd: input.windowEnd,
    }) as any[];
    return rows.map((row) => ({
      cardType: row.card_type as CardUsageCardType,
      cardId: row.card_id as string,
      usageCount: Number(row.usage_count),
      lastUsedAt: row.last_used_at as string,
    }));
  }

  /** All-time successful agent/IDE fetches for the playbook details signal. */
  async countSuccessfulPlaybookFetches(playbookId: string): Promise<number> {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS count
      FROM card_usage_events
      WHERE card_type = 'playbook'
        AND card_id = ?
        AND action = 'fetch'
        AND success = 1
    `).get(playbookId) as { count: number };
    return row.count;
  }

  private mapFeedbackSignalRow(row: any): FeedbackSignal {
    return {
      id: row.id,
      source: row.source as FeedbackSignalSource,
      sourceRef: row.source_ref ?? null,
      failureSummary: row.failure_summary,
      userFeedbackExcerpt: row.user_feedback_excerpt,
      correctedOutputHint: row.corrected_output_hint ?? null,
      candidatePlaybookId: row.candidate_playbook_id ?? null,
      candidateDeckId: row.candidate_deck_id ?? null,
      linkedPatchId: row.linked_patch_id ?? null,
      status: row.status as FeedbackSignalStatus,
      createdAt: row.created_at,
    };
  }

  async createFeedbackSignal(input: {
    id: string;
    source: FeedbackSignalSource;
    sourceRef: string | null;
    failureSummary: string;
    userFeedbackExcerpt: string;
    correctedOutputHint: string | null;
    candidatePlaybookId: string | null;
    candidateDeckId: string | null;
    linkedPatchId: string | null;
    status: FeedbackSignalStatus;
  }): Promise<FeedbackSignal> {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO feedback_signals (
        id, source, source_ref, failure_summary, user_feedback_excerpt,
        corrected_output_hint, candidate_playbook_id, candidate_deck_id,
        linked_patch_id, status, created_at
      ) VALUES (
        @id, @source, @source_ref, @failure_summary, @user_feedback_excerpt,
        @corrected_output_hint, @candidate_playbook_id, @candidate_deck_id,
        @linked_patch_id, @status, @created_at
      )
    `).run({
      id: input.id,
      source: input.source,
      source_ref: input.sourceRef,
      failure_summary: input.failureSummary,
      user_feedback_excerpt: input.userFeedbackExcerpt,
      corrected_output_hint: input.correctedOutputHint,
      candidate_playbook_id: input.candidatePlaybookId,
      candidate_deck_id: input.candidateDeckId,
      linked_patch_id: input.linkedPatchId,
      status: input.status,
      created_at: now,
    });
    return (await this.getFeedbackSignal(input.id))!;
  }

  async getFeedbackSignal(id: string): Promise<FeedbackSignal | null> {
    const row = this.db.prepare('SELECT * FROM feedback_signals WHERE id = ?').get(id) as any;
    return row ? this.mapFeedbackSignalRow(row) : null;
  }

  private feedbackInProposalClause(exclude: boolean | undefined): string {
    if (!exclude) return '';
    return `AND NOT (
      linked_patch_id IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM playbook_patches pp
        WHERE pp.id = feedback_signals.linked_patch_id AND pp.status = 'proposed'
      )
    )`;
  }

  async listFeedbackSignals(filter?: {
    status?: FeedbackSignalStatus;
    candidatePlaybookId?: string;
    candidateDeckId?: string;
    excludeInProposal?: boolean;
  }): Promise<FeedbackSignal[]> {
    const clauses: string[] = [];
    const params: Record<string, string> = {};
    if (filter?.status) {
      clauses.push('status = @status');
      params.status = filter.status;
    }
    if (filter?.candidatePlaybookId) {
      clauses.push('candidate_playbook_id = @candidate_playbook_id');
      params.candidate_playbook_id = filter.candidatePlaybookId;
    }
    if (filter?.candidateDeckId) {
      clauses.push('candidate_deck_id = @candidate_deck_id');
      params.candidate_deck_id = filter.candidateDeckId;
    }
    const whereBase = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const exclude = this.feedbackInProposalClause(filter?.excludeInProposal);
    const where =
      exclude && !whereBase
        ? `WHERE ${exclude.replace(/^AND\s+/, '')}`
        : `${whereBase} ${exclude}`.trim();
    const rows = this.db
      .prepare(`SELECT * FROM feedback_signals ${where} ORDER BY created_at ASC`)
      .all(params) as any[];
    return rows.map((row) => this.mapFeedbackSignalRow(row));
  }

  async countFeedbackSignals(filter?: {
    status?: FeedbackSignalStatus;
    playbookId?: string;
    excludeInProposal?: boolean;
  }): Promise<number> {
    const clauses: string[] = [];
    const params: Record<string, string> = {};
    if (filter?.status) {
      clauses.push('status = @status');
      params.status = filter.status;
    }
    if (filter?.playbookId) {
      clauses.push('candidate_playbook_id = @playbook_id');
      params.playbook_id = filter.playbookId;
    }
    const whereBase = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const exclude = this.feedbackInProposalClause(filter?.excludeInProposal);
    const where =
      exclude && !whereBase
        ? `WHERE ${exclude.replace(/^AND\s+/, '')}`
        : `${whereBase} ${exclude}`.trim();
    const row = this.db
      .prepare(`SELECT COUNT(*) as count FROM feedback_signals ${where}`)
      .get(params) as { count: number };
    return row.count;
  }

  async updateFeedbackSignalStatus(
    id: string,
    status: FeedbackSignalStatus,
    linkedPatchId: string | null | undefined = undefined,
  ): Promise<FeedbackSignal | null> {
    if (linkedPatchId === undefined) {
      const result = this.db
        .prepare('UPDATE feedback_signals SET status = @status WHERE id = @id')
        .run({ id, status });
      if (result.changes === 0) return null;
    } else {
      const result = this.db
        .prepare(
          'UPDATE feedback_signals SET status = @status, linked_patch_id = @linked_patch_id WHERE id = @id',
        )
        .run({ id, status, linked_patch_id: linkedPatchId });
      if (result.changes === 0) return null;
    }
    return this.getFeedbackSignal(id);
  }

  /** Clear link after reject/stale; signals stay/return open for new proposals. */
  async reopenSignalsForPatch(patchId: string): Promise<number> {
    const result = this.db
      .prepare(
        `UPDATE feedback_signals
         SET status = 'open', linked_patch_id = NULL
         WHERE linked_patch_id = ?`,
      )
      .run(patchId);
    return result.changes;
  }

  /** Mark linked signals actioned when a patch is accepted. */
  async actionSignalsForPatch(patchId: string): Promise<number> {
    const result = this.db
      .prepare(
        `UPDATE feedback_signals
         SET status = 'actioned'
         WHERE linked_patch_id = ? AND status = 'open'`,
      )
      .run(patchId);
    return result.changes;
  }

  async isSignalLinkedToProposedPatch(signal: FeedbackSignal): Promise<boolean> {
    if (!signal.linkedPatchId) return false;
    const patch = await this.getPlaybookPatch(signal.linkedPatchId);
    return patch?.status === 'proposed';
  }

  private mapEvaluationScenarioRow(row: any): EvaluationScenario {
    return EvaluationScenarioSchema.parse({
      id: row.id,
      targetPlaybookId: row.target_playbook_id,
      name: row.name,
      description: row.description ?? '',
      taskInput: row.task_input,
      historicalFailedOutput: row.historical_failed_output ?? null,
      expectations: JSON.parse(row.expectations_json),
      sourceSignalIds: JSON.parse(row.source_signal_ids_json),
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  }

  private async validateEvaluationScenarioReferences(
    targetPlaybookId: string,
    sourceSignalIds: string[],
  ): Promise<void> {
    if (!(await this.getPlaybook(targetPlaybookId))) {
      throw new Error(`Referenced playbook not found: ${targetPlaybookId}`);
    }
    for (const signalId of sourceSignalIds) {
      if (!(await this.getFeedbackSignal(signalId))) {
        throw new Error(`Referenced feedback signal not found: ${signalId}`);
      }
    }
  }

  async createEvaluationScenario(
    input: CreateEvaluationScenarioInput,
  ): Promise<EvaluationScenario> {
    const now = new Date().toISOString();
    const scenario = EvaluationScenarioSchema.parse({
      ...input,
      id: input.id ?? `es_${generateShortId()}`,
      createdAt: now,
      updatedAt: now,
    });
    await this.validateEvaluationScenarioReferences(
      scenario.targetPlaybookId,
      scenario.sourceSignalIds,
    );
    this.db.prepare(`
      INSERT INTO evaluation_scenarios (
        id, target_playbook_id, name, description, task_input, historical_failed_output,
        expectations_json, source_signal_ids_json, status, created_at, updated_at
      ) VALUES (
        @id, @target_playbook_id, @name, @description, @task_input, @historical_failed_output,
        @expectations_json, @source_signal_ids_json, @status, @created_at, @updated_at
      )
    `).run({
      id: scenario.id,
      target_playbook_id: scenario.targetPlaybookId,
      name: scenario.name,
      description: scenario.description,
      task_input: scenario.taskInput,
      historical_failed_output: scenario.historicalFailedOutput,
      expectations_json: JSON.stringify(scenario.expectations),
      source_signal_ids_json: JSON.stringify(scenario.sourceSignalIds),
      status: scenario.status,
      created_at: scenario.createdAt,
      updated_at: scenario.updatedAt,
    });
    return scenario;
  }

  async getEvaluationScenario(id: string): Promise<EvaluationScenario | null> {
    const row = this.db
      .prepare('SELECT * FROM evaluation_scenarios WHERE id = ?')
      .get(id);
    return row ? this.mapEvaluationScenarioRow(row) : null;
  }

  async listEvaluationScenarios(filter?: {
    targetPlaybookId?: string;
    status?: EvaluationScenarioStatus;
  }): Promise<EvaluationScenario[]> {
    const clauses: string[] = [];
    const params: Record<string, string> = {};
    if (filter?.targetPlaybookId) {
      clauses.push('target_playbook_id = @target_playbook_id');
      params.target_playbook_id = filter.targetPlaybookId;
    }
    if (filter?.status) {
      clauses.push('status = @status');
      params.status = filter.status;
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM evaluation_scenarios ${where} ORDER BY created_at ASC, id ASC`)
      .all(params);
    return rows.map((row) => this.mapEvaluationScenarioRow(row));
  }

  async updateEvaluationScenario(
    id: string,
    input: UpdateEvaluationScenarioInput,
  ): Promise<EvaluationScenario | null> {
    const existing = await this.getEvaluationScenario(id);
    if (!existing) return null;
    const updated = EvaluationScenarioSchema.parse({
      ...existing,
      ...input,
      id,
      createdAt: existing.createdAt,
      updatedAt: new Date().toISOString(),
    });
    await this.validateEvaluationScenarioReferences(
      updated.targetPlaybookId,
      updated.sourceSignalIds,
    );
    this.db.prepare(`
      UPDATE evaluation_scenarios SET
        target_playbook_id = @target_playbook_id,
        name = @name,
        description = @description,
        task_input = @task_input,
        historical_failed_output = @historical_failed_output,
        expectations_json = @expectations_json,
        source_signal_ids_json = @source_signal_ids_json,
        status = @status,
        updated_at = @updated_at
      WHERE id = @id
    `).run({
      id,
      target_playbook_id: updated.targetPlaybookId,
      name: updated.name,
      description: updated.description,
      task_input: updated.taskInput,
      historical_failed_output: updated.historicalFailedOutput,
      expectations_json: JSON.stringify(updated.expectations),
      source_signal_ids_json: JSON.stringify(updated.sourceSignalIds),
      status: updated.status,
      updated_at: updated.updatedAt,
    });
    return updated;
  }

  // Cleanup
  getSqliteDatabase(): Database.Database {
    return this.db;
  }

  close(): void {
    this.db.close();
  }
}
