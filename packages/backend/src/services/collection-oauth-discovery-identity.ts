import { createHash } from 'node:crypto';
import type { Service } from '@agent-deck/shared';

function stableHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers || Object.keys(headers).length === 0) {
    return undefined;
  }
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(headers).sort()) {
    sorted[key] = headers[key];
  }
  return sorted;
}

/** Canonical discovery inputs (values never persisted — hashed for the cache key). */
export function collectionOAuthDiscoveryIdentityMaterial(
  service: Service,
): string {
  return JSON.stringify({
    type: service.type,
    url: service.url,
    headers: stableHeaders(service.headers),
  });
}

/** Discovery inputs that change what MCP OAuth discovery returns. */
export function computeCollectionOAuthDiscoveryIdentity(service: Service): string {
  return createHash('sha256')
    .update(collectionOAuthDiscoveryIdentityMaterial(service), 'utf8')
    .digest('hex');
}