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
 * grant (or a read-scoped grant) are all denied without minting. The
 * provider response is verified before the token is handed back: it
 * must cover exactly the one repository, exactly the least-privilege
 * `contents` permission, and carry a provider expiry still in the
 * future — an already-expired provider token is a denial and the token
 * is discarded, never returned.
 *
 * The minted token exists only in the return value of a successful
 * mint (the grant issuance/renewal response, once). It is never
 * persisted, logged, audited, or placed in an MCP response; denial
 * results carry a fixed reason code and nothing else.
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
  repositoryId: number;
  permissions: { contents: 'read' | 'write' };
};

export type CreateInstallationTokenResult = {
  token: string;
  expiresAt: string;
  repositoryIds: number[];
  permissions: Record<string, string>;
};

/**
 * The GitHub App installation surface the mint needs. Implementations
 * throw on transport/provider failure (mapped to fixed denials by the
 * service — provider error bodies may echo request data and are never
 * forwarded).
 */
export interface GitHubInstallationProvider {
  listInstallationRepositories(input: {
    jwt: string;
    installationId: string;
  }): Promise<InstallationRepository[]>;
  createInstallationToken(
    input: CreateInstallationTokenInput,
  ): Promise<CreateInstallationTokenResult>;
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
 * HTTP provider against the GitHub REST API. Repository resolution goes
 * through the installation's own repository list (JWT-authenticated):
 * the approved repository id is exactly the list entry whose full name
 * matches, so a repository outside the installation is never tokenized.
 * Token creation then names that single id and the single `contents`
 * permission — the mock in the grant-auth fixture pins both requests.
 */
export class HttpGitHubInstallationProvider implements GitHubInstallationProvider {
  constructor(
    private readonly fetchImpl: FetchLike = (url, init) => fetch(url, init),
    private readonly baseUrl: string = 'https://api.github.com',
  ) {}

  private headers(jwt: string): Record<string, string> {
    return {
      Authorization: `Bearer ${jwt}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'agent-deck',
    };
  }

  async listInstallationRepositories(input: {
    jwt: string;
    installationId: string;
  }): Promise<InstallationRepository[]> {
    const repositories: InstallationRepository[] = [];
    let pageUrl: string | null =
      `${this.baseUrl}/app/installations/${encodeURIComponent(input.installationId)}/repositories?per_page=100&page=1`;
    // Bounded pagination: an installation listing is not unbounded input.
    for (let page = 0; pageUrl && page < 10; page += 1) {
      const response = await this.fetchImpl(pageUrl, {
        method: 'GET',
        headers: this.headers(input.jwt),
      });
      if (!response.ok) {
        throw new Error('GitHub provider request failed');
      }
      const body = (await response.json()) as {
        repositories?: Array<{ id?: unknown; full_name?: unknown }>;
      };
      for (const entry of body.repositories ?? []) {
        if (typeof entry.id === 'number' && typeof entry.full_name === 'string') {
          repositories.push({ id: entry.id, fullName: entry.full_name });
        }
      }
      pageUrl = nextPageUrl(response.headers.get('link'));
    }
    return repositories;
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
          repository_ids: [input.repositoryId],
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
      repositories?: Array<{ id?: unknown }>;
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
    return {
      token: body.token,
      expiresAt: body.expires_at,
      repositoryIds: (body.repositories ?? [])
        .map((entry) => entry.id)
        .filter((id): id is number => typeof id === 'number'),
      permissions,
    };
  }
}

/** Extract the `rel="next"` target from an RFC 5988 Link header, if any. */
function nextPageUrl(linkHeader: string | null): string | null {
  if (!linkHeader) {
    return null;
  }
  for (const part of linkHeader.split(',')) {
    const match = /<([^>]+)>;\s*rel="next"/.exec(part);
    if (match) {
      return match[1];
    }
  }
  return null;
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
   * Mint for a persisted grant: revoked and expired grants are denied
   * before any scope or provider work, so a revoke request invalidates
   * issued access immediately and a renewal past the grant expiry can
   * never resurrect repository access.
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
    });
  }

  /**
   * Mint for an explicit scope (grant issuance mints before persisting,
   * so a denial leaves no grant behind). Every scope/request mismatch
   * denies with zero provider calls; only a fully approved request
   * reaches signing and the provider.
   */
  async mintForScope(input: {
    scope: JobGrantRepositoryScope | null;
    profile: RunnerGrantProfile | null;
    requested?: RepositoryTokenRequest;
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
    try {
      const repositories = await this.provider.listInstallationRepositories({
        jwt,
        installationId: scope.installationId,
      });
      const approved = repositories.find(
        (entry) => entry.fullName.toLowerCase() === `${scope.owner}/${scope.repo}`.toLowerCase(),
      );
      if (!approved) {
        return { ok: false, reason: 'repository_mismatch' };
      }
      const created = await this.provider.createInstallationToken({
        jwt,
        installationId: scope.installationId,
        repositoryId: approved.id,
        permissions,
      });
      return this.verifyCreated(created, approved.id, permissions);
    } catch {
      return { ok: false, reason: 'provider_denied' };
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
   * exactly the approved repository, exactly the requested contents
   * permission, and a provider expiry still in the future. Anything
   * else — including an already-expired provider token — is a denial
   * and the token is dropped.
   */
  private verifyCreated(
    created: CreateInstallationTokenResult,
    repositoryId: number,
    permissions: { contents: 'read' | 'write' },
  ): RepositoryTokenResult {
    if (
      created.repositoryIds.length !== 1 ||
      created.repositoryIds[0] !== repositoryId ||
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
      repositoryId,
      permissions,
    };
  }
}
