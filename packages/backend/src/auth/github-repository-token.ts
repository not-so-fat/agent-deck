import { createSign } from 'node:crypto';

import type { SecretStore } from '../vault/secret-store';
import {
  JOB_GRANT_REPOSITORY_EXTENSION_VERSION,
  repositoryContentsPermission,
  type JobGrantRepositoryOperation,
  type JobGrantRepositoryScope,
  type RunnerGrantProfile,
} from './job-grant-contract';

/**
 * NOT-1289: mint a short-lived GitHub App installation token for the one
 * repository a runner grant authorizes — on the VPS, least-privilege,
 * and only ever from the grant's persisted scope.
 *
 * Signing material lives in the configured secret store (the NOT-1285
 * dedicated-vault store on the VPS; Keychain/encrypted-file locally):
 * the app id and the RSA private key are read per mint from
 * `GITHUB_APP_ID_ACCOUNT` / `GITHUB_APP_PRIVATE_KEY_ACCOUNT`. There is
 * no environment fallback for the key and no PAT fallback of any kind:
 * missing or unreadable signing material is a denial with zero provider
 * calls, fixed reason strings, and no key material in any result.
 *
 * The scope checks run before any provider call: a grant without a
 * repository extension (missing approval), a request naming another
 * repository or installation, and a push request against a readonly
 * grant (or a read-scoped grant) are all denied without minting.
 *
 * Minting uses only the App-JWT-supported flow: `POST
 * /app/installations/{id}/access_tokens` restricted by the approved
 * repository name (`repositories: [<name>]` — one of the two selection
 * fields GitHub's create-token contract supports, alongside
 * `repository_ids`; there is no `repository_names` field, and GitHub
 * ignores unknown fields and defaults a request with no selection to
 * every repository the installation can access) and the single
 * `contents` permission. (GitHub's repository listing, `GET
 * /installation/repositories`, is authenticated with an already-created
 * installation token — there is no App-JWT listing endpoint, and none
 * is called.) The provider response is then verified before the token
 * is handed back: the returned selection must be exactly the one
 * approved repository (id and full name), the permissions exactly the
 * least-privilege `contents` permission, and the provider expiry still
 * in the future. A token that fails verification — already expired, or
 * wider than approved — is revoked at the provider and discarded,
 * never returned; if that revocation itself fails, the token stays in
 * the revocable registry (below) so a later revoke retries it.
 *
 * The minted token exists in the return value of a successful mint
 * (the grant issuance/renewal response, once) and in this service's
 * revocable registry keyed by grant id, so a revoke request can
 * invalidate the issued credential at GitHub (`DELETE
 * /installation/token`) instead of only blocking new mints. The
 * registry is mirrored into the configured secret store (one account
 * per grant, alongside the signing material), so the revocable
 * reference survives an ordinary process restart: a fresh service
 * instance over the same store can still revoke tokens minted by its
 * predecessor. Entries are pruned once the provider expiry passes,
 * and the store entry is deleted when the last live token for a grant
 * is revoked. The token is never written to the grant row, logged,
 * audited, or placed in an MCP response; denial results carry a fixed
 * reason code and nothing else. (Tokens minted before this registry
 * was persisted lived in memory only; their references cannot be
 * recovered retroactively, so they are bounded by their ≤1h provider
 * expiry — local grant revocation still blocks authentication and any
 * new mint for them.)
 */

export const GITHUB_APP_ID_ACCOUNT = 'github-app:app-id';
export const GITHUB_APP_PRIVATE_KEY_ACCOUNT = 'github-app:private-key';

export type RepositoryTokenDenialReason =
  | 'missing_repository_approval'
  | 'unsupported_extension_version'
  | 'repository_mismatch'
  | 'installation_mismatch'
  | 'operation_not_approved'
  | 'grant_revoked'
  | 'grant_expired'
  | 'signing_material_unavailable'
  | 'provider_denied'
  | 'provider_scope_mismatch'
  | 'provider_token_expired';

export type RepositoryTokenResult =
  | {
      ok: true;
      /**
       * Shown once in the issuance/renewal response; never logged or
       * audited, and never on the grant row. Retained only in the
       * configured secret store (keyed by grant id) so a later revoke
       * can invalidate it at the provider, including after a restart.
       */
      token: string;
      expiresAt: string;
      repositoryId: number;
      permissions: { contents: 'read' | 'write' };
    }
  | { ok: false; reason: RepositoryTokenDenialReason };

/** What a caller asks to mint; omitted fields default to the grant scope. */
export type RepositoryTokenRequest = {
  owner?: string;
  repo?: string;
  operation?: JobGrantRepositoryOperation;
  installationId?: string;
};

/** Structural view of a persisted grant the mint checks before delegating. */
export type MintableGrant = {
  /** Grant id, when known — keys the revocable registry. */
  id?: string;
  repositoryScope: JobGrantRepositoryScope | null;
  profile: RunnerGrantProfile | null;
  expiresAt: string | null;
  revokedAt: string | null;
};

export type InstallationRepository = {
  id: number;
  fullName: string;
};

export type CreateInstallationTokenInput = {
  jwt: string;
  installationId: string;
  /** The one approved repository name (no owner) to restrict the token to. */
  repositoryName: string;
  permissions: { contents: 'read' | 'write' };
};

export type CreateInstallationTokenResult = {
  token: string;
  expiresAt: string;
  /** The selection GitHub actually granted; verified before hand-back. */
  repositories: InstallationRepository[];
  permissions: Record<string, string>;
};

/**
 * The GitHub App installation surface the mint needs — only calls an
 * App JWT (or the issued installation token itself, for revocation)
 * can actually authenticate. Implementations throw on
 * transport/provider failure (mapped to fixed denials by the service —
 * provider error bodies may echo request data and are never forwarded).
 */
export interface GitHubInstallationProvider {
  createInstallationToken(
    input: CreateInstallationTokenInput,
  ): Promise<CreateInstallationTokenResult>;
  /**
   * Revoke an issued installation token at GitHub (`DELETE
   * /installation/token`, authenticated with the token itself). Throws
   * on transport/provider failure; callers treat failure as "not
   * revoked" and never see provider error bodies.
   */
  revokeInstallationToken(input: { token: string }): Promise<void>;
}

function base64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

/**
 * Sign a GitHub App JWT (RS256) for `appId` with the PEM private key.
 * Timestamps follow GitHub's bounds: issued-at backdated one minute for
 * clock skew, expiry nine minutes out (ten-minute maximum lifetime).
 */
export function signGitHubAppJwt(appId: string, privateKeyPem: string, nowMs: number): string {
  const seconds = Math.floor(nowMs / 1000);
  const signingInput = `${base64urlJson({ alg: 'RS256', typ: 'JWT' })}.${base64urlJson({
    iss: appId,
    iat: seconds - 60,
    exp: seconds + 540,
  })}`;
  // Secret stores may carry the PEM with literal \n escapes; normalize.
  const pem = privateKeyPem.includes('\\n') ? privateKeyPem.replace(/\\n/g, '\n') : privateKeyPem;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput, 'utf8');
  signer.end();
  const signature = signer.sign(pem).toString('base64url');
  return `${signingInput}.${signature}`;
}

type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}>;

/**
 * HTTP provider against the GitHub REST API using only endpoints an
 * App JWT (or the issued token itself) can authenticate:
 * - create: `POST /app/installations/{id}/access_tokens` restricted by
 *   `repositories: [approvedName]` (GitHub's supported name-selection
 *   field; `repository_ids` is the id-selection alternative) and the
 *   single `contents` permission. There is no JWT-authenticated
 *   repository listing, so none is attempted — the returned
 *   `repositories` selection is verified by the service instead.
 * - revoke: `DELETE /installation/token`, authenticated with the
 *   installation token being revoked.
 * The mock in the grant-auth fixture pins both requests.
 */
export class HttpGitHubInstallationProvider implements GitHubInstallationProvider {
  constructor(
    private readonly fetchImpl: FetchLike = (url, init) => fetch(url, init),
    private readonly baseUrl: string = 'https://api.github.com',
  ) {}

  private headers(bearer: string): Record<string, string> {
    return {
      Authorization: `Bearer ${bearer}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'agent-deck',
    };
  }

  async createInstallationToken(
    input: CreateInstallationTokenInput,
  ): Promise<CreateInstallationTokenResult> {
    const response = await this.fetchImpl(
      `${this.baseUrl}/app/installations/${encodeURIComponent(input.installationId)}/access_tokens`,
      {
        method: 'POST',
        headers: { ...this.headers(input.jwt), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          // GitHub's create-token contract accepts `repositories`
          // (names) or `repository_ids`; with neither, the token
          // defaults to every repository the installation can access.
          repositories: [input.repositoryName],
          permissions: { contents: input.permissions.contents },
        }),
      },
    );
    if (!response.ok) {
      throw new Error('GitHub provider request failed');
    }
    const body = (await response.json()) as {
      token?: unknown;
      expires_at?: unknown;
      permissions?: Record<string, unknown>;
      repositories?: Array<{ id?: unknown; full_name?: unknown }>;
    };
    if (typeof body.token !== 'string' || !body.token || typeof body.expires_at !== 'string') {
      throw new Error('GitHub provider request failed');
    }
    const permissions: Record<string, string> = {};
    for (const [key, value] of Object.entries(body.permissions ?? {})) {
      if (typeof value === 'string') {
        permissions[key] = value;
      }
    }
    const repositories: InstallationRepository[] = [];
    for (const entry of body.repositories ?? []) {
      if (typeof entry.id === 'number') {
        repositories.push({
          id: entry.id,
          fullName: typeof entry.full_name === 'string' ? entry.full_name : '',
        });
      }
    }
    return {
      token: body.token,
      expiresAt: body.expires_at,
      repositories,
      permissions,
    };
  }

  async revokeInstallationToken(input: { token: string }): Promise<void> {
    const response = await this.fetchImpl(`${this.baseUrl}/installation/token`, {
      method: 'DELETE',
      headers: this.headers(input.token),
    });
    if (!response.ok) {
      throw new Error('GitHub provider request failed');
    }
  }
}

/** One live issued installation token retained for later revocation. */
type IssuedTokenEntry = { token: string; expiresAtMs: number };

/**
 * Secret-store account holding a grant's revocable registry entries
 * (`{ token, expiresAtMs }[]` as JSON). Grant ids are internally
 * generated (`ag_<uuid>`), but the account name must also be safe for
 * file-backed stores: anything outside `[A-Za-z0-9_-]` is base64url
 * encoded under a distinct prefix instead of interpolated raw.
 */
function issuedTokenAccount(grantId: string): string {
  return /^[A-Za-z0-9_-]+$/.test(grantId)
    ? `github-app:issued-token:${grantId}`
    : `github-app:issued-token-b64:${Buffer.from(grantId, 'utf8').toString('base64url')}`;
}

function parseIssuedTokenEntries(raw: string | null): IssuedTokenEntry[] {
  if (!raw) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  const entries: IssuedTokenEntry[] = [];
  for (const entry of parsed) {
    if (
      entry &&
      typeof entry === 'object' &&
      typeof (entry as { token?: unknown }).token === 'string' &&
      (entry as { token: string }).token &&
      typeof (entry as { expiresAtMs?: unknown }).expiresAtMs === 'number' &&
      Number.isFinite((entry as { expiresAtMs: number }).expiresAtMs)
    ) {
      entries.push({
        token: (entry as { token: string }).token,
        expiresAtMs: (entry as { expiresAtMs: number }).expiresAtMs,
      });
    }
  }
  return entries;
}

/**
 * NOT-1289 minting service. One instance per process, bound to the
 * configured secret store; the provider and clock are injectable so the
 * grant-auth fixture replays the whole flow against a mock installation
 * under virtual time with no live calls.
 */
export class GitHubRepositoryTokenService {
  constructor(
    private readonly secretStore: SecretStore,
    private readonly provider: GitHubInstallationProvider = new HttpGitHubInstallationProvider(),
    private readonly now: () => number = Date.now,
  ) {}

  /** One live (not yet provider-revoked, unexpired) issued token. */
  private readonly issuedByGrant = new Map<string, IssuedTokenEntry[]>();

  /**
   * Grants whose in-memory entries are not yet mirrored in the secret
   * store (a persist attempt failed). For those grants `loadIssued`
   * unions memory with the store instead of treating the store as
   * authoritative; the flag clears on the next successful persist.
   */
  private readonly unpersistedGrants = new Set<string>();

  /**
   * Mint for a persisted grant: revoked and expired grants are denied
   * before any scope or provider work, so a revoke request invalidates
   * issued access immediately and a renewal past the grant expiry can
   * never resurrect repository access. A successful mint is retained
   * under the grant id so `revokeForGrant` can invalidate it later.
   */
  async mintForGrant(
    grant: MintableGrant,
    requested: RepositoryTokenRequest = {},
  ): Promise<RepositoryTokenResult> {
    if (grant.revokedAt) {
      return { ok: false, reason: 'grant_revoked' };
    }
    if (grant.expiresAt && Date.parse(grant.expiresAt) <= this.now()) {
      return { ok: false, reason: 'grant_expired' };
    }
    return this.mintForScope({
      scope: grant.repositoryScope,
      profile: grant.profile,
      requested,
      grantId: grant.id,
    });
  }

  /**
   * Mint for an explicit scope (grant issuance mints before persisting,
   * so a denial leaves no grant behind; the caller then retains the
   * result under the new grant id via `rememberIssuedToken`). Every
   * scope/request mismatch denies with zero provider calls; only a
   * fully approved request reaches signing and the provider.
   */
  async mintForScope(input: {
    scope: JobGrantRepositoryScope | null;
    profile: RunnerGrantProfile | null;
    requested?: RepositoryTokenRequest;
    grantId?: string;
  }): Promise<RepositoryTokenResult> {
    const { scope, profile } = input;
    const requested = input.requested ?? {};
    if (!scope) {
      return { ok: false, reason: 'missing_repository_approval' };
    }
    if (scope.extensionVersion !== JOB_GRANT_REPOSITORY_EXTENSION_VERSION) {
      return { ok: false, reason: 'unsupported_extension_version' };
    }
    const operation = requested.operation ?? scope.operation;
    if (
      (operation !== 'read' && operation !== 'push') ||
      (operation === 'push' && (profile !== 'edit' || scope.operation !== 'push')) ||
      (scope.operation === 'push' && profile !== 'edit')
    ) {
      return { ok: false, reason: 'operation_not_approved' };
    }
    const owner = (requested.owner ?? scope.owner).trim();
    const repo = (requested.repo ?? scope.repo).trim();
    if (
      owner.toLowerCase() !== scope.owner.toLowerCase() ||
      repo.toLowerCase() !== scope.repo.toLowerCase()
    ) {
      return { ok: false, reason: 'repository_mismatch' };
    }
    const installationId = (requested.installationId ?? scope.installationId).trim();
    if (installationId !== scope.installationId) {
      return { ok: false, reason: 'installation_mismatch' };
    }

    const signing = await this.loadSigningMaterial();
    if (!signing) {
      return { ok: false, reason: 'signing_material_unavailable' };
    }
    let jwt: string;
    try {
      jwt = signGitHubAppJwt(signing.appId, signing.privateKeyPem, this.now());
    } catch {
      return { ok: false, reason: 'signing_material_unavailable' };
    }

    const permissions = { contents: repositoryContentsPermission(operation) };
    this.pruneExpiredIssued();
    let created: CreateInstallationTokenResult;
    try {
      created = await this.provider.createInstallationToken({
        jwt,
        installationId: scope.installationId,
        repositoryName: scope.repo,
        permissions,
      });
    } catch {
      return { ok: false, reason: 'provider_denied' };
    }
    const verdict = this.verifyCreated(created, scope, permissions);
    if (!verdict.ok) {
      // A created-but-unusable token (expired, or wider/different than
      // approved) must not linger at the provider: revoke it, then
      // drop it. If that revocation fails, retain it alongside the
      // grant's live entries so a later revoke retries it instead of
      // losing the only reference to a wider-than-approved credential.
      // The denial still carries no token.
      if (!(await this.tryRevokeToken(created.token)) && input.grantId) {
        await this.trackIssuedForRevocation(
          input.grantId,
          created.token,
          Date.parse(created.expiresAt),
        );
      }
      return verdict;
    }
    if (input.grantId) {
      const retained = await this.retainIssued(
        input.grantId,
        verdict.token,
        Date.parse(verdict.expiresAt),
      );
      if (!retained) {
        // Renewal is atomic: the superseded token could not be revoked,
        // so the new token is not handed out (retainIssued revoked it,
        // or kept it tracked for a later retry if that failed too) and
        // the grant's previous credential remains the live one.
        return { ok: false, reason: 'provider_denied' };
      }
    }
    return verdict;
  }

  /**
   * Retain a token minted before its grant existed (issuance mints
   * first, persists second) under the new grant id, so a later revoke
   * can invalidate it at GitHub — including after a process restart,
   * because the entry is persisted in the configured secret store.
   * Supersedes any previous entry. Returns false when a superseded
   * token could not be revoked, or when the registry write fails and
   * the token had to be revoked instead of retained (see
   * `retainIssued`); the freshly issued grant has no predecessor, so
   * callers normally see true.
   */
  async rememberIssuedToken(
    grantId: string,
    token: string,
    expiresAt: string,
  ): Promise<boolean> {
    const expiresAtMs = Date.parse(expiresAt);
    if (!grantId || !token || !Number.isFinite(expiresAtMs)) {
      return false;
    }
    return this.retainIssued(grantId, token, expiresAtMs);
  }

  /**
   * Invalidate every live installation token retained for `grantId`
   * at GitHub (`DELETE /installation/token` each). Returns true only
   * when at least one retained token existed and the provider revoked
   * all of them; tokens whose revocation fails are kept (in memory
   * and in the secret store) so a repeated revoke request — possibly
   * from a restarted process — can retry them, and callers must
   * report the credential as not revoked. No retained token (a grant
   * without a repository scope, or one whose tokens already expired
   * or were revoked) is a provider-free false.
   */
  async revokeForGrant(grantId: string): Promise<boolean> {
    if (!grantId) {
      return false;
    }
    const existing = await this.loadIssued(grantId);
    if (!existing.length) {
      return false;
    }
    const remaining: IssuedTokenEntry[] = [];
    for (const entry of existing) {
      if (!(await this.tryRevokeToken(entry.token))) {
        remaining.push(entry);
      }
    }
    this.setIssued(grantId, remaining);
    await this.persistIssued(grantId, remaining);
    return remaining.length === 0;
  }

  /**
   * Store `token` as the grant's one live credential, revoking every
   * superseded entry first. Returns true only when no distinct
   * previous token remains live. When a superseded revocation fails,
   * the renewal fails atomically: those entries stay tracked for
   * retry, the new token is revoked and not handed out — unless that
   * revocation also fails, in which case the new token is tracked
   * alongside them for a later revoke. A reference to a live provider
   * credential is therefore never dropped on failure.
   */
  private async retainIssued(
    grantId: string,
    token: string,
    expiresAtMs: number,
  ): Promise<boolean> {
    const existing = await this.loadIssued(grantId);
    const sameToken = existing.find((entry) => entry.token === token);
    const fresh: IssuedTokenEntry = {
      token,
      expiresAtMs: sameToken ? Math.max(sameToken.expiresAtMs, expiresAtMs) : expiresAtMs,
    };
    const failed: IssuedTokenEntry[] = [];
    for (const entry of existing) {
      if (entry.token !== token && !(await this.tryRevokeToken(entry.token))) {
        failed.push(entry);
      }
    }
    if (failed.length > 0) {
      const retained = (await this.tryRevokeToken(token)) ? failed : [...failed, fresh];
      this.setIssued(grantId, retained);
      await this.persistIssued(grantId, retained);
      return false;
    }
    const retained = [fresh];
    this.setIssued(grantId, retained);
    if (await this.persistIssued(grantId, retained)) {
      return true;
    }
    // The revocable reference could not be persisted: after a restart
    // the credential would be unrecoverable, so it must not be handed
    // out. Revoke it at the provider; if that fails too, keep it
    // tracked in memory (persistIssued marked the grant unpersisted,
    // so loadIssued unions it with the store) for a later retry — and
    // deny either way.
    if (await this.tryRevokeToken(token)) {
      this.setIssued(grantId, []);
      await this.persistIssued(grantId, []);
    }
    return false;
  }

  /**
   * Track a discarded token whose provider revocation failed,
   * alongside (never instead of) the grant's live entries, so a
   * later revoke retries it. Already-expired tokens need no tracking.
   */
  private async trackIssuedForRevocation(
    grantId: string,
    token: string,
    expiresAtMs: number,
  ): Promise<void> {
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= this.now()) {
      return;
    }
    const existing = await this.loadIssued(grantId);
    if (existing.some((entry) => entry.token === token)) {
      return;
    }
    const retained = [...existing, { token, expiresAtMs }];
    this.setIssued(grantId, retained);
    await this.persistIssued(grantId, retained);
  }

  /** Provider revocation as a boolean; never throws, never logs the token. */
  private async tryRevokeToken(token: string): Promise<boolean> {
    try {
      await this.provider.revokeInstallationToken({ token });
      return true;
    } catch {
      return false;
    }
  }

  private setIssued(grantId: string, entries: IssuedTokenEntry[]): void {
    if (entries.length) {
      this.issuedByGrant.set(grantId, entries);
    } else {
      this.issuedByGrant.delete(grantId);
    }
  }

  /**
   * Load a grant's live entries, merging the secret-store mirror so a
   * restarted process sees its predecessor's tokens. When the store
   * read succeeds and no persist is outstanding, the store is
   * authoritative (a predecessor's revoke is not resurrected from this
   * instance's stale memory); while a persist is outstanding, memory
   * and store are unioned so unpersisted entries are never lost.
   * Expired entries are pruned. Store failures degrade to memory.
   */
  private async loadIssued(grantId: string): Promise<IssuedTokenEntry[]> {
    let persisted: IssuedTokenEntry[] | null = null;
    try {
      persisted = parseIssuedTokenEntries(
        await this.secretStore.get(issuedTokenAccount(grantId)),
      );
    } catch {
      persisted = null;
    }
    const memory = this.issuedByGrant.get(grantId) ?? [];
    let merged: IssuedTokenEntry[];
    if (persisted === null) {
      merged = memory;
    } else if (this.unpersistedGrants.has(grantId)) {
      const byToken = new Map<string, IssuedTokenEntry>();
      for (const entry of [...persisted, ...memory]) {
        const previous = byToken.get(entry.token);
        if (!previous || entry.expiresAtMs > previous.expiresAtMs) {
          byToken.set(entry.token, entry);
        }
      }
      merged = [...byToken.values()];
    } else {
      merged = persisted;
    }
    const live = merged.filter((entry) => entry.expiresAtMs > this.now());
    this.setIssued(grantId, live);
    return live;
  }

  /**
   * Mirror a grant's live entries into the configured secret store
   * (deleting the account when none remain). Best-effort: on failure
   * the grant is marked unpersisted so `loadIssued` keeps unioning
   * memory until a later mutation persists successfully. Never throws
   * and never logs entry contents.
   */
  private async persistIssued(grantId: string, entries: IssuedTokenEntry[]): Promise<boolean> {
    try {
      if (entries.length) {
        await this.secretStore.set(issuedTokenAccount(grantId), JSON.stringify(entries));
      } else {
        await this.secretStore.delete(issuedTokenAccount(grantId));
      }
      this.unpersistedGrants.delete(grantId);
      return true;
    } catch {
      this.unpersistedGrants.add(grantId);
      return false;
    }
  }

  private pruneExpiredIssued(): void {
    const nowMs = this.now();
    for (const [grantId, entries] of this.issuedByGrant) {
      this.setIssued(
        grantId,
        entries.filter((entry) => entry.expiresAtMs > nowMs),
      );
    }
  }

  /** Read signing material from the configured secret store; never throws. */
  private async loadSigningMaterial(): Promise<{ appId: string; privateKeyPem: string } | null> {
    try {
      const [appIdRaw, privateKeyRaw] = await Promise.all([
        this.secretStore.get(GITHUB_APP_ID_ACCOUNT),
        this.secretStore.get(GITHUB_APP_PRIVATE_KEY_ACCOUNT),
      ]);
      const appId = appIdRaw?.trim() ?? '';
      const privateKeyPem = privateKeyRaw?.trim() ?? '';
      return appId && privateKeyPem ? { appId, privateKeyPem } : null;
    } catch {
      return null;
    }
  }

  /**
   * Verify the provider response before any token leaves the service:
   * the returned selection must be exactly the one approved repository
   * (one entry whose full name is the approved `owner/repo`), the
   * permissions exactly the requested contents permission, and the
   * provider expiry still in the future. Anything else — including an
   * already-expired provider token — is a denial and the caller
   * revokes and drops the token.
   */
  private verifyCreated(
    created: CreateInstallationTokenResult,
    scope: JobGrantRepositoryScope,
    permissions: { contents: 'read' | 'write' },
  ): RepositoryTokenResult {
    const approvedFullName = `${scope.owner}/${scope.repo}`.toLowerCase();
    if (
      created.repositories.length !== 1 ||
      created.repositories[0].fullName.toLowerCase() !== approvedFullName ||
      Object.keys(created.permissions).length !== 1 ||
      created.permissions.contents !== permissions.contents
    ) {
      return { ok: false, reason: 'provider_scope_mismatch' };
    }
    const expiresMs = Date.parse(created.expiresAt);
    if (!Number.isFinite(expiresMs)) {
      return { ok: false, reason: 'provider_denied' };
    }
    if (expiresMs <= this.now()) {
      return { ok: false, reason: 'provider_token_expired' };
    }
    return {
      ok: true,
      token: created.token,
      expiresAt: new Date(expiresMs).toISOString(),
      repositoryId: created.repositories[0].id,
      permissions,
    };
  }
}
