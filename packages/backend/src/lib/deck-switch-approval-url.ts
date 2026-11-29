import { resolveDashboardOrigin } from './paths';

/**
 * NOT-632: the browser approval page for one pending deck-switch request,
 * relative to the dashboard origin. Same path the menubar inbox opens.
 */
export function deckSwitchApprovalPath(requestId: string, runtimeSessionId: string): string {
  return `/deck-switch/approve?request=${encodeURIComponent(requestId)}&session=${encodeURIComponent(runtimeSessionId)}`;
}

/** Wildcard bind addresses are not browsable; point at loopback instead. */
const WILDCARD_HOSTS = new Set(['0.0.0.0', '[::]', '::']);

/**
 * Normalize a configured origin to `origin + mount-prefix path` (no query,
 * fragment, or trailing slash). Returns null unless the value is a valid
 * http(s) URL. Approval links only — dashboard-access links intentionally do
 * not share this: the dashboard SPA serves its routes from `/` only, so
 * `normalizeDashboardAccessOrigin` keeps the origin alone instead of a
 * prefix that would land on NotFound.
 */
export function normalizeOrigin(raw: string): string | null {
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
  // trailing slash so the approval path appends cleanly.
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}

/**
 * Absolute base for approval links: `AGENT_DECK_PUBLIC_URL` when it is a
 * valid http(s) URL (a headless host reached from another device), else the
 * local dashboard origin.
 */
export function resolveApprovalBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const publicUrl = env.AGENT_DECK_PUBLIC_URL?.trim();
  if (publicUrl) {
    const normalized = normalizeOrigin(publicUrl);
    if (normalized) {
      return normalized;
    }
  }
  return normalizeOrigin(resolveDashboardOrigin()) ?? 'http://127.0.0.1:8000';
}

/** Absolute browser approval link for one pending deck-switch request. */
export function deckSwitchApprovalUrl(
  requestId: string,
  runtimeSessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return `${resolveApprovalBaseUrl(env)}${deckSwitchApprovalPath(requestId, runtimeSessionId)}`;
}

/** Human-readable pointer to the approval link for a still-pending request. */
export function deckSwitchPendingMessage(approvalUrl: string): string {
  return (
    `Deck switch is pending human approval; the active deck is unchanged. ` +
    `The human can approve or decline it at ${approvalUrl} or from the menubar pending-requests inbox.`
  );
}

/**
 * The browser approval page for one pending credential-run request,
 * relative to the dashboard origin. Same origin rules as deck-switch links.
 */
export function credentialRunApprovalPath(requestId: string, runtimeSessionId: string): string {
  return `/credential-run/approve?request=${encodeURIComponent(requestId)}&session=${encodeURIComponent(runtimeSessionId)}`;
}

/** Absolute browser approval link for one pending credential-run request. */
export function credentialRunApprovalUrl(
  requestId: string,
  runtimeSessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return `${resolveApprovalBaseUrl(env)}${credentialRunApprovalPath(requestId, runtimeSessionId)}`;
}

/** Human-readable pointer to the approval link for a still-pending run. */
export function credentialRunPendingMessage(approvalUrl: string, requestId: string): string {
  return (
    `Credential run ${requestId} is pending human approval; nothing has executed and no secrets were resolved. ` +
    `The human can approve or decline it at ${approvalUrl} or from the menubar pending-requests inbox. ` +
    `After approval, call run_with_credentials again with identical input to execute.`
  );
}
