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

/** Discovery inputs that change what MCP OAuth discovery returns. */
export function computeCollectionOAuthDiscoveryIdentity(service: Service): string {
  return JSON.stringify({
    type: service.type,
    url: service.url,
    headers: stableHeaders(service.headers),
  });
}