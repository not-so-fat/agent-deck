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
 * repository name (`repository_names`) and the single `contents`
 * permission. (GitHub's repository listing, `GET
 * /installation/repositories`, is authenticated with an already-created
 * installation token — there is no App-JWT listing endpoint, and none
 * is called.) The provider response is then verified before the token
 * is handed back: the returned selection must be exactly the one
 * approved repository (id and full name), the permissions exactly the
 * least-privilege `contents` permission, and the provider expiry still
 * in the future. A token that fails verification — already expired, or
 * wider than approved — is revoked at the provider and discarded,
 * never returned.
 *
 * The minted token exists in the return value of a successful mint
 * (the grant issuance/renewal response, once) and, in memory only, in
 * this service's revocable registry keyed by grant id, so a revoke
 * request can invalidate the issued credential at GitHub (`DELETE
 * /installation/token`) instead of only blocking new mints. It is
 * never persisted to disk, logged, audited, or placed in an MCP
 * response; denial results carry a fixed reason code and nothing else.
 * Retention is process-local: after a restart the registry is empty
 * and an already-issued token simply expires at its provider expiry
 * (≤1h) — local grant revocation still blocks authentication and any
 * new mint.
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
      /** Shown once in the issuance/renewal response; never stored or logged. */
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
  /** Grant id, when known — keys the in-memory revocable registry. */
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
 *   `repository_names: [approvedName]` and the single `contents`
 *   permission. There is no JWT-authenticated repository listing, so
 *   none is attempted — the returned `repositories` selection is
 *   verified by the service instead.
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
          repository_names: [input.repositoryName],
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

  /**
   * In-memory revocable registry: grant id → the one live installation
   * token minted for it. Process-local only (see the module note on
   * restart), pruned once the provider expiry passes. A re-mint for
   * the same grant revokes the superseded token at the provider.
   */
  private readonly issuedByGrant = new Map<string, { token: string; expiresAtMs: number }>();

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
      // approved) must not linger at the provider: revoke it
      // best-effort, then drop it. The denial still carries no token.
      await this.revokeTokenBestEffort(created.token);
      return verdict;
    }
    if (input.grantId) {
      await this.retainIssued(input.grantId, verdict.token, Date.parse(verdict.expiresAt));
    }
    return verdict;
  }

  /**
   * Retain a token minted before its grant existed (issuance mints
   * first, persists second) under the new grant id, so a later revoke
   * can invalidate it at GitHub. Supersedes any previous entry.
   */
  async rememberIssuedToken(grantId: string, token: string, expiresAt: string): Promise<void> {
    const expiresAtMs = Date.parse(expiresAt);
    if (!grantId || !token || !Number.isFinite(expiresAtMs)) {
      return;
    }
    await this.retainIssued(grantId, token, expiresAtMs);
  }

  /**
   * Invalidate the installation token issued for `grantId` at GitHub
   * (`DELETE /installation/token`). Returns true only when a retained
   * token existed and the provider revoked it; on provider failure the
   * entry is kept so a repeated revoke request can retry, and callers
   * must report the credential as not revoked. No retained token (a
   * grant without a repository scope, or one minted by a previous
   * process) is a provider-free false.
   */
  async revokeForGrant(grantId: string): Promise<boolean> {
    this.pruneExpiredIssued();
    const issued = this.issuedByGrant.get(grantId);
    if (!issued) {
      return false;
    }
    try {
      await this.provider.revokeInstallationToken({ token: issued.token });
    } catch {
      return false;
    }
    this.issuedByGrant.delete(grantId);
    return true;
  }

  /** Store the live token for a grant, revoking any superseded one. */
  private async retainIssued(grantId: string, token: string, expiresAtMs: number): Promise<void> {
    this.pruneExpiredIssued();
    const previous = this.issuedByGrant.get(grantId);
    this.issuedByGrant.set(grantId, { token, expiresAtMs });
    if (previous && previous.token !== token) {
      await this.revokeTokenBestEffort(previous.token);
    }
  }

  /** Best-effort provider revocation; never throws, never logs the token. */
  private async revokeTokenBestEffort(token: string): Promise<void> {
    try {
      await this.provider.revokeInstallationToken({ token });
    } catch {
      // The token is dropped either way; an already-expired token is
      // refused by the provider and needs no further action.
    }
  }

  private pruneExpiredIssued(): void {
    const nowMs = this.now();
    for (const [grantId, issued] of this.issuedByGrant) {
      if (issued.expiresAtMs <= nowMs) {
        this.issuedByGrant.delete(grantId);
      }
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
