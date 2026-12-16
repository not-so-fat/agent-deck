import type { BundleService } from '@agent-deck/shared';
import type { Service } from '@agent-deck/shared';

/** Header names that must never enter export bundles or the git-friendly store. */
const SECRET_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'x-auth-token',
  'x-access-token',
  'x-secret-key',
]);

function isSecretHeaderName(name: string): boolean {
  const lower = name.toLowerCase();
  if (SECRET_HEADER_NAMES.has(lower)) {
    return true;
  }
  // Catch variants like X-Foo-Api-Key / My-Access-Token
  return (
    lower.includes('api-key') ||
    lower.includes('access-token') ||
    lower.includes('auth-token') ||
    lower.endsWith('-secret') ||
    lower.endsWith('-password')
  );
}

/** Strip Authorization and other secret-like headers from service config snapshots. */
export function stripAuthorizationHeader(
  headers?: Record<string, string> | null,
): Record<string, string> | undefined {
  if (!headers) {
    return undefined;
  }
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (isSecretHeaderName(key)) {
      continue;
    }
    next[key] = value;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

/**
 * Partition headers into secret vs non-secret using the same classifier the
 * export/store path uses. Secret headers belong in the local ServiceHeaderVault;
 * non-secret headers stay on the service row and in the git-synced store.
 */
export function splitSecretHeaders(headers?: Record<string, string> | null): {
  secret: Record<string, string>;
  nonSecret: Record<string, string>;
} {
  const secret: Record<string, string> = {};
  const nonSecret: Record<string, string> = {};
  if (headers) {
    for (const [key, value] of Object.entries(headers)) {
      if (isSecretHeaderName(key)) {
        secret[key] = value;
      } else {
        nonSecret[key] = value;
      }
    }
  }
  return { secret, nonSecret };
}

function presentString(value: string | null | undefined): string | undefined {
  return value == null || value === '' ? undefined : value;
}

/** Create-safe service snapshot for export bundles (no secrets, no runtime state). */
export function sanitizeServiceForExport(service: Service): BundleService {
  const headers = stripAuthorizationHeader(service.headers);
  const description = presentString(service.description);
  const iconUrl = presentString(service.iconUrl);
  const oauthClientId = presentString(service.oauthClientId);
  const oauthAuthorizationUrl = presentString(service.oauthAuthorizationUrl);
  const oauthTokenUrl = presentString(service.oauthTokenUrl);
  const oauthRedirectUri = presentString(service.oauthRedirectUri);
  const oauthScope = presentString(service.oauthScope);
  const localCommand = presentString(service.localCommand);
  const localWorkingDir = presentString(service.localWorkingDir);

  return {
    id: service.id,
    name: service.name,
    type: service.type,
    url: service.url,
    ...(description ? { description } : {}),
    ...(service.cardColor ? { cardColor: service.cardColor } : {}),
    ...(iconUrl ? { iconUrl } : {}),
    disabledToolNames: service.disabledToolNames ?? [],
    ...(headers ? { headers } : {}),
    ...(oauthClientId ? { oauthClientId } : {}),
    ...(oauthAuthorizationUrl ? { oauthAuthorizationUrl } : {}),
    ...(oauthTokenUrl ? { oauthTokenUrl } : {}),
    ...(oauthRedirectUri ? { oauthRedirectUri } : {}),
    ...(oauthScope ? { oauthScope } : {}),
    ...(localCommand ? { localCommand } : {}),
    ...(service.localArgs?.length ? { localArgs: service.localArgs } : {}),
    ...(localWorkingDir ? { localWorkingDir } : {}),
  };
}

export function serviceNeedsOauthReconnect(service: BundleService): boolean {
  return Boolean(
    service.oauthClientId ||
      service.oauthAuthorizationUrl ||
      service.oauthTokenUrl,
  );
}

/** Keys that must never appear on an exported service object. */
export const FORBIDDEN_EXPORT_SERVICE_KEYS = [
  'oauthClientSecret',
  'oauthAccessToken',
  'oauthRefreshToken',
  'oauthTokenExpiresAt',
  'oauthState',
  'oauthHasToken',
  'oauthRefreshRejected',
  'hostSkipped',
  'localEnv',
  'credentialId',
  'health',
  'isConnected',
  'lastPing',
  'registeredAt',
  'updatedAt',
] as const;
