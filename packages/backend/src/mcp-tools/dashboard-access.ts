/**
 * One-time dashboard access links over MCP (`create_dashboard_access_url`).
 *
 * When the owner asks an agent for Agent Deck dashboard access, the agent
 * calls this no-argument tool and hands back a ready-to-open URL. The link
 * signs the owner into the existing dashboard exactly once through the
 * established bootstrap flow (`POST /api/dashboard-auth/bootstrap/nonce`
 * issuance plus atomic `POST /api/dashboard-auth/bootstrap/session`
 * redemption) and expires after {@link DASHBOARD_NONCE_TTL_MS}.
 *
 * Trust model: redemption creates a dashboard session, so minting is
 * owner-level access. There is no owner proof on a local MCP binding (a
 * deck binding, an agent-admin lease, a loopback peer address behind a
 * proxy, or a remote bearer each prove nothing about the owner), so the
 * tool additionally requires the narrowly scoped, default-off
 * `AGENT_DECK_MCP_DASHBOARD_ACCESS=1` opt-in. Enable it only on a
 * single-owner local MCP deployment where every local bearer-free session
 * is owner-equivalent. Even with the opt-in, hosted deployments
 * (`AGENT_DECK_HOSTED_MODE=1` / `AGENT_DECK_MCP_REQUIRE_BEARER=1`) and
 * remote-grant, worker, unassigned, and unbound sessions are denied — the
 * hosted owner sign-in flow is unchanged.
 *
 * The browser destination resolves from trusted server configuration only:
 * a valid `AGENT_DECK_PUBLIC_URL`, else the configured
 * `AGENT_DECK_DASHBOARD_URL`, else the actual local dashboard origin.
 * Caller inputs and inbound Host/forwarded headers never influence it.
 * A configured proxy mount prefix is preserved (`https://host/app/` mints
 * `https://host/app/?bootstrap=...`): the dashboard SPA routes and its API
 * calls are mount-aware, so the link opens where the proxy actually serves
 * the dashboard. The proxy must mount the backend (UI plus API) at that
 * prefix with prefix-stripping. The admin secret stays server-side (the MCP
 * server mints through the existing trusted-writer endpoint, like
 * deck-switch approval commits); no secret, cookie, or nonce appears in
 * logs or error details. The minted URL itself is sensitive until
 * redemption.
 *
 * Minting additionally requires a live backend-recognized runtime lease:
 * the handler awaits `host.refreshRuntimeSession()` before reading the
 * minting credential or issuing the nonce, so an expired or revoked lease
 * (in particular an assignment-bound session whose follow-up refresh
 * failure was swallowed by the transport layer) cannot mint.
 */

import fs from 'node:fs';

import { DASHBOARD_NONCE_TTL_MS, assertTestOwnedPath } from '@agent-deck/shared';

import { readAdminSecretFromEnvOrFile } from '../trusted-session/admin-secret';
import type { McpToolHost } from './register';

export const CREATE_DASHBOARD_ACCESS_URL_TOOL = 'create_dashboard_access_url';

/**
 * Default-off opt-in for single-owner local MCP deployments. Any other
 * value (including unset) denies every call.
 */
export const DASHBOARD_ACCESS_OPT_IN_ENV_VAR = 'AGENT_DECK_MCP_DASHBOARD_ACCESS';

/** Same literal as `MCP_REQUIRE_BEARER_ENV_VAR` in mcp-server.ts (importing it would cycle). */
const MCP_REQUIRE_BEARER_ENV_VAR = 'AGENT_DECK_MCP_REQUIRE_BEARER';

export const CREATE_DASHBOARD_ACCESS_URL_TITLE = 'Create Dashboard Access URL';

export const CREATE_DASHBOARD_ACCESS_URL_DESCRIPTION =
  'Create a one-time Agent Deck dashboard sign-in link for the owner. Use only when the owner asks for dashboard access: returns an absolute ready-to-open URL carrying a single-use bootstrap nonce (expires in 2 minutes), a one-time indicator, the expiry, and handling instructions — hand the URL to the owner promptly. Takes no arguments; the destination resolves from trusted server configuration, never from caller input. Requires the single-owner local opt-in AGENT_DECK_MCP_DASHBOARD_ACCESS=1 plus a bound local session with a live lease; hosted, remote-grant, worker, and unassigned sessions are denied.';

export const DASHBOARD_ACCESS_INSTRUCTIONS =
  'Open this URL promptly in the owner\'s browser: it signs the dashboard in exactly once and expires in 2 minutes. ' +
  'Treat the link as a credential until it is used — do not share, log, or store it. ' +
  'If it expires or was already used, call create_dashboard_access_url again for a fresh link.';

export function isDashboardAccessViaMcpEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[DASHBOARD_ACCESS_OPT_IN_ENV_VAR]?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

export function isDashboardAccessHostedDeployment(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.AGENT_DECK_HOSTED_MODE?.trim() === '1') {
    return true;
  }
  const raw = env[MCP_REQUIRE_BEARER_ENV_VAR]?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

/** Wildcard bind addresses are not browsable; point at loopback instead. */
const WILDCARD_HOSTS = new Set(['0.0.0.0', '[::]', '::']);

/**
 * Normalize a configured dashboard location to `origin + mount-prefix
 * path` (no query, fragment, or trailing slash). Returns null unless the
 * value is a valid http(s) URL. A proxy mount prefix is preserved —
 * dropping it would mint a link that is unrouted or belongs to another
 * application — matching the approval-link `normalizeOrigin` semantics.
 */
export function normalizeDashboardAccessOrigin(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return null;
  }
  if (WILDCARD_HOSTS.has(url.hostname)) {
    url.hostname = '127.0.0.1';
  }
  // Keep a path prefix (reverse proxy mount), drop query/fragment and the
  // trailing slash so the bootstrap path appends cleanly.
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}

/**
 * Bracket a bare IPv6 literal so it interpolates into a URL host position.
 * Already-bracketed values and hostnames pass through untouched.
 */
export function bracketDashboardAccessHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

/**
 * Browser destination for the access link, from trusted server
 * configuration only. A valid `AGENT_DECK_PUBLIC_URL` wins (a configured
 * proxy mount prefix is preserved); an invalid one is skipped, never
 * trusted. A set `AGENT_DECK_DASHBOARD_URL` is authoritative — when it is
 * unusable the resolution fails closed instead of handing the owner a
 * localhost URL that cannot work where the operator intended. Otherwise
 * the actual local dashboard origin: the bundled UI's `HOST:PORT`
 * (wildcards mapped to loopback, IPv6 literals bracketed), or the
 * dev-server origin when no UI is bundled. Returns null when nothing
 * usable resolves.
 */
export function resolveDashboardAccessBaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const publicUrl = env.AGENT_DECK_PUBLIC_URL?.trim();
  if (publicUrl) {
    const normalized = normalizeDashboardAccessOrigin(publicUrl);
    if (normalized) {
      return normalized;
    }
  }
  const dashboardUrl = env.AGENT_DECK_DASHBOARD_URL?.trim();
  if (dashboardUrl) {
    return normalizeDashboardAccessOrigin(dashboardUrl);
  }
  const uiDistRaw = env.AGENT_DECK_UI_DIST?.trim();
  // Guard before the existsSync: a hostile override must be rejected before
  // any I/O touches it (NOT-801 D1).
  const uiDist = uiDistRaw ? assertTestOwnedPath('AGENT_DECK_UI_DIST', uiDistRaw) : undefined;
  if (uiDist && fs.existsSync(uiDist)) {
    const host = env.HOST?.trim() || '127.0.0.1';
    const port = env.PORT?.trim() || '8000';
    return normalizeDashboardAccessOrigin(`http://${bracketDashboardAccessHost(host)}:${port}`);
  }
  return 'http://localhost:3000';
}

/**
 * Absolute sign-in link: the trusted dashboard base (a preserved proxy
 * mount prefix included) plus the opaque bootstrap nonce at its dashboard
 * root. Null when either input is unusable.
 */
export function buildDashboardAccessUrl(baseUrl: string, nonce: string): string | null {
  const token = nonce.trim();
  if (!token) {
    return null;
  }
  const base = normalizeDashboardAccessOrigin(baseUrl);
  if (!base) {
    return null;
  }
  return `${base}/?bootstrap=${encodeURIComponent(token)}`;
}

export type DashboardAccessSessionFlags = {
  hasRuntimeSession: boolean;
  isUnassigned: boolean;
  isGrant: boolean;
  isWorker: boolean;
};

export function checkDashboardAccessEligibility(
  flags: DashboardAccessSessionFlags,
  env: NodeJS.ProcessEnv = process.env,
): { ok: true } | { ok: false; reason: string } {
  if (!isDashboardAccessViaMcpEnabled(env)) {
    return {
      ok: false,
      reason:
        'Dashboard access links are disabled on this MCP server. The owner can enable single-owner local minting ' +
        'with AGENT_DECK_MCP_DASHBOARD_ACCESS=1 (see docs/MCP_DASHBOARD_ACCESS.md) — hosted, remote-grant, worker, ' +
        'and unassigned sessions stay denied even then.',
    };
  }
  if (isDashboardAccessHostedDeployment(env)) {
    return {
      ok: false,
      reason:
        'Dashboard access links are not available in hosted mode. The owner signs in through the hosted dashboard sign-in page instead.',
    };
  }
  if (flags.isUnassigned || !flags.hasRuntimeSession) {
    return {
      ok: false,
      reason: 'No deck selected for this connection — dashboard access links need a bound local session.',
    };
  }
  if (flags.isGrant) {
    return {
      ok: false,
      reason:
        'Dashboard access links are not available to remote-grant sessions. Ask the owner to open the dashboard directly.',
    };
  }
  if (flags.isWorker) {
    return {
      ok: false,
      reason: 'Dashboard access links are not available to worker sessions.',
    };
  }
  return { ok: true };
}

export type DashboardAccessResult = {
  url: string;
  oneTime: true;
  expiresInMs: number;
  instructions: string;
};

/**
 * Mint one dashboard access link for the calling session. Every failure —
 * ineligible caller, stale runtime lease, unusable origin configuration,
 * missing server credential, refused issuance — answers a clear tool
 * error that carries no secret, cookie, nonce, or URL.
 */
export async function handleCreateDashboardAccessUrl(host: McpToolHost): Promise<unknown> {
  try {
    const sessionId = host.getSessionId();
    const binding = host.sessionBinding;
    const snapshot = binding.getBinding(sessionId);
    // Unknown session predicates fail closed: a host that cannot prove the
    // session is bound, assigned, local, and leader-only is denied. The
    // predicates stay method calls — detaching them would lose `this` on the
    // real binding store.
    const flags: DashboardAccessSessionFlags = {
      hasRuntimeSession:
        typeof snapshot.runtimeSessionId === 'string' && snapshot.runtimeSessionId.trim().length > 0,
      isUnassigned: binding.isUnassigned?.(sessionId) ?? true,
      isGrant: binding.isGrantSession?.(sessionId) ?? true,
      isWorker:
        typeof binding.getWorkerSession === 'function'
          ? binding.getWorkerSession(sessionId) != null
          : true,
    };
    const eligibility = checkDashboardAccessEligibility(flags);
    if (!eligibility.ok) {
      return host.toolError(new Error(eligibility.reason));
    }

    // Live lease proof: the in-memory binding alone is not enough — an
    // expired or revoked runtime session stays in the snapshot (assignment
    // follow-ups swallow refresh failures at the transport layer), so mint
    // only after the backend recognizes the lease. Before the credential
    // read and the nonce issuance, never after.
    try {
      await host.refreshRuntimeSession();
    } catch {
      return host.toolError(
        new Error(
          'Dashboard access links need a live session: this session\'s lease expired or was revoked. ' +
            'Reconnect (or ask the owner to re-approve the assignment) and call again.',
        ),
      );
    }

    const base = resolveDashboardAccessBaseUrl();
    if (!base) {
      return host.toolError(
        new Error(
          'Dashboard URL configuration is unusable (AGENT_DECK_PUBLIC_URL / AGENT_DECK_DASHBOARD_URL / local origin). ' +
            'The owner must fix the server dashboard configuration before a link can be minted.',
        ),
      );
    }

    const secret = await readAdminSecretFromEnvOrFile();
    if (!secret) {
      return host.toolError(
        new Error(
          'Dashboard access is temporarily unavailable: the MCP server holds no credential to mint a sign-in link.',
        ),
      );
    }

    let minted: { nonce?: unknown; expiresInMs?: unknown } | null = null;
    try {
      minted = (await host.callBackendAPI('/api/dashboard-auth/bootstrap/nonce', {
        method: 'POST',
        headers: { Authorization: `Bearer ${secret}` },
      })) as { nonce?: unknown; expiresInMs?: unknown } | null;
    } catch {
      return host.toolError(
        new Error('Dashboard access minting failed: the backend refused or could not issue a sign-in nonce.'),
      );
    }
    const nonce = typeof minted?.nonce === 'string' ? minted.nonce.trim() : '';
    if (!nonce) {
      return host.toolError(
        new Error('Dashboard access minting failed: the backend returned no sign-in nonce.'),
      );
    }

    const url = buildDashboardAccessUrl(base, nonce);
    if (!url) {
      return host.toolError(
        new Error(
          'Dashboard URL configuration is unusable: could not build a sign-in link from the configured origin.',
        ),
      );
    }

    const rawExpires = minted?.expiresInMs;
    const expiresInMs =
      typeof rawExpires === 'number' && Number.isFinite(rawExpires) && rawExpires > 0
        ? Math.floor(rawExpires)
        : DASHBOARD_NONCE_TTL_MS;
    const result: DashboardAccessResult = {
      url,
      oneTime: true,
      expiresInMs,
      instructions: DASHBOARD_ACCESS_INSTRUCTIONS,
    };
    return host.toolResult(result);
  } catch (error) {
    return host.toolError(error);
  }
}
