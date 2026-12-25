/**
 * Daemon-only secrets that must never reach a process the daemon launches on
 * an agent's behalf (client preflight probes, `exec`
 * children, local MCP servers). A short explicit denylist, not an allowlist:
 * every other inherited variable (PATH, HOME, client auth such as
 * ANTHROPIC_API_KEY / META_API_KEY, ...) still passes through unchanged.
 *
 * This only removes the secrets from the child's environment. It does not
 * stop a same-OS-user child from reading the files they came from.
 */
export const DAEMON_ONLY_SECRET_ENV_VARS = [
  // Vault master key (vault/encrypted-file-secret-store.ts VAULT_KEY_ENV_VAR).
  'AGENT_DECK_VAULT_KEY',
  // 1Password Connect API token (vault/onepassword-secret-store.ts
  // ONEPASSWORD_CONNECT_TOKEN_ENV_VAR) — VPS-only daemon credential.
  'AGENT_DECK_ONEPASSWORD_CONNECT_TOKEN',
  // 1Password service-account token (NOT-1484 SDK mode,
  // ONEPASSWORD_SERVICE_ACCOUNT_TOKEN_ENV_VAR) — backend-only credential,
  // never forwarded to workers.
  'AGENT_DECK_ONEPASSWORD_SERVICE_ACCOUNT_TOKEN',
  // Owner admin secret (trusted-session/admin-secret.ts, cli/admin-secret.ts).
  'AGENT_DECK_ADMIN_SECRET',
  // Hosted owner bootstrap secret (server/index.ts).
  'AGENT_DECK_OWNER_BOOTSTRAP_SECRET',
  // Shared OAuth app client secret (config/shared-oauth-apps.ts).
  'AGENT_DECK_SLACK_CLIENT_SECRET',
] as const;

/**
 * A full copy of `base` (default `process.env`) minus the daemon-only
 * secrets, plus `overrides`. The denylist applies after the overrides, so
 * no caller can re-add a denylisted secret through them. Always a complete
 * env: callers pass it as `env`, which REPLACES the child environment (node
 * spawn and the Claude Agent SDK alike).
 */
export function workerEnv(
  base: NodeJS.ProcessEnv = process.env,
  overrides?: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      env[key] = value;
    }
  }
  for (const name of DAEMON_ONLY_SECRET_ENV_VARS) {
    delete env[name];
  }
  return env;
}
