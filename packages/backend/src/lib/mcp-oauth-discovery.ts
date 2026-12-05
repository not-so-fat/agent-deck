import {
  inferOAuthProvider,
  resolveOAuthSetupMode,
  type OAuthSetupMode,
} from '../data/oauth-provider-guides';
import { DestinationGuardError, guardedFetch } from './destination-guard';
import {
  beginMcpDiscovery,
  discoveryTimedOut,
  discoveryTimeoutResult,
  MCP_DISCOVERY_TIMEOUT_ERROR,
} from './mcp-discovery-budget';

interface ProtectedResourceMetadata {
  resource?: string;
  resource_name?: string;
  authorization_servers?: string[];
  scopes_supported?: string[];
  bearer_methods_supported?: string[];
}

interface AuthorizationServerMetadata {
  issuer?: string;
  authorization_endpoint?: string;
  token_endpoint?: string;
  scopes_supported?: string[];
  registration_endpoint?: string;
}

export type McpOAuthDiscovery = {
  required: boolean;
  resourceName?: string;
  issuer?: string;
  authorizationUrl?: string;
  tokenUrl?: string;
  scopesSupported?: string[];
  bearerMethodsSupported?: string[];
  provider?: string;
  setupMode?: OAuthSetupMode;
  supportsDynamicRegistration?: boolean;
  error?: string;
};

export type McpOAuthDiscoveryOptions = {
  /** Upstream cancellation; always combined with the discovery budget by this entry point. */
  signal?: AbortSignal;
};

function finalizeOAuthDiscovery(
  serviceUrl: string,
  oauth: McpOAuthDiscovery,
  authServers: string[] = [],
): McpOAuthDiscovery {
  const provider = oauth.provider ?? inferOAuthProvider(serviceUrl, authServers);
  const setupMode = resolveOAuthSetupMode(provider, oauth.supportsDynamicRegistration);
  return {
    ...oauth,
    provider,
    setupMode,
    supportsDynamicRegistration:
      setupMode === 'dynamic' ? true : oauth.supportsDynamicRegistration ?? false,
  };
}

function protectedResourceCandidates(serviceUrl: string): string[] {
  const parsed = new URL(serviceUrl);
  const path = parsed.pathname.replace(/\/$/, '');
  const candidates = new Set<string>([
    `${parsed.origin}/.well-known/oauth-protected-resource`,
  ]);

  if (path && path !== '/') {
    candidates.add(`${parsed.origin}/.well-known/oauth-protected-resource${path}`);
    candidates.add(`${parsed.origin}/.well-known/oauth-protected-resource${path}/`);
  }

  return [...candidates];
}

function cancelResponseBody(body: ReadableStream<Uint8Array> | null): void {
  if (!body) return;
  void body.cancel().catch(() => {
    // Body may already be locked to an active reader; ignore invalid-state rejects.
  });
}

async function readJsonWithSignal(response: Response, signal?: AbortSignal): Promise<unknown> {
  if (!signal) return response.json();
  if (signal.aborted) {
    cancelResponseBody(response.body);
    throw signal.reason ?? new Error('Aborted');
  }

  const body = response.body;
  if (!body) {
    return response.json();
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';

  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (outcome: 'resolve' | 'reject', value: unknown) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (outcome === 'resolve') resolve(value);
      else reject(value);
    };

    const onAbort = () => {
      const reason = signal.reason ?? new Error('Aborted');
      void reader.cancel(reason).catch(() => {
        // Reader may already be closed after a failed read.
      });
      settle('reject', reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });

    const pump = (): void => {
      if (settled) return;
      void reader.read().then(
        ({ done, value }) => {
          if (settled) return;
          if (signal.aborted) {
            onAbort();
            return;
          }
          if (done) {
            try {
              settle('resolve', text.length > 0 ? JSON.parse(text) : null);
            } catch (error) {
              settle('reject', error);
            }
            return;
          }
          text += decoder.decode(value, { stream: true });
          pump();
        },
        (error) => {
          settle('reject', error);
        },
      );
    };
    pump();
  });
}

async function fetchJson(url: string, signal?: AbortSignal): Promise<unknown | null> {
  if (signal?.aborted) {
    if (discoveryTimedOut(signal)) throw signal.reason;
    return null;
  }
  try {
    const response = await guardedFetch(url, {
      headers: { Accept: 'application/json' },
      signal,
    });
    if (!response.ok) {
      return null;
    }
    return await readJsonWithSignal(response, signal);
  } catch (error) {
    if (signal?.aborted && discoveryTimedOut(signal)) throw error;
    if (error instanceof DestinationGuardError) throw error;
    return null;
  }
}

async function fetchAuthorizationServerMetadata(
  issuerOrAsUrl: string,
  signal?: AbortSignal,
): Promise<AuthorizationServerMetadata | null> {
  const trimmed = issuerOrAsUrl.replace(/\/$/, '');
  const candidates = trimmed.includes('/.well-known/')
    ? [trimmed]
    : [
        `${trimmed}/.well-known/oauth-authorization-server`,
        `${trimmed}/.well-known/openid-configuration`,
      ];

  for (const candidate of candidates) {
    if (signal?.aborted) return null;
    const data = await fetchJson(candidate, signal);
    if (data && typeof data === 'object') {
      return data as AuthorizationServerMetadata;
    }
  }

  return null;
}

function applyKnownProviderFallbacks(
  serviceUrl: string,
  authServers: string[],
  oauth: McpOAuthDiscovery,
): McpOAuthDiscovery {
  if (authServers.some((server) => server.includes('github.com/login/oauth'))) {
    return finalizeOAuthDiscovery(serviceUrl, {
      ...oauth,
      required: true,
      provider: 'github',
      authorizationUrl: 'https://github.com/login/oauth/authorize',
      tokenUrl: 'https://github.com/login/oauth/access_token',
      supportsDynamicRegistration: false,
    }, authServers);
  }

  return finalizeOAuthDiscovery(serviceUrl, oauth, authServers);
}

async function resolveFromProtectedResource(
  serviceUrl: string,
  metadata: ProtectedResourceMetadata,
  signal?: AbortSignal,
): Promise<McpOAuthDiscovery> {
  const oauth: McpOAuthDiscovery = {
    required: true,
    resourceName: metadata.resource_name ?? metadata.resource,
    scopesSupported: metadata.scopes_supported ?? [],
    bearerMethodsSupported: metadata.bearer_methods_supported ?? [],
  };

  const authServers = metadata.authorization_servers ?? [];
  if (authServers.length === 0) {
    return finalizeOAuthDiscovery(serviceUrl, oauth, authServers);
  }

  const asMeta = await fetchAuthorizationServerMetadata(authServers[0]!, signal);
  if (asMeta) {
    oauth.issuer = asMeta.issuer;
    oauth.authorizationUrl = asMeta.authorization_endpoint;
    oauth.tokenUrl = asMeta.token_endpoint;
    oauth.scopesSupported = asMeta.scopes_supported ?? oauth.scopesSupported;
    oauth.supportsDynamicRegistration = Boolean(asMeta.registration_endpoint);
  }

  return applyKnownProviderFallbacks(serviceUrl, authServers, oauth);
}

async function probeWwwAuthenticate(serviceUrl: string, signal?: AbortSignal): Promise<string | null> {
  const headers = {
    Accept: 'application/json, text/event-stream',
    'Content-Type': 'application/json',
  };

  for (const method of ['GET', 'POST'] as const) {
    if (signal?.aborted) return null;
    try {
      const init: RequestInit =
        method === 'GET'
          ? { method, headers: { Accept: headers.Accept }, signal }
          : {
              method,
              headers,
              signal,
              body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
            };
      const response = await guardedFetch(serviceUrl, init);
      const wwwAuth = response.headers.get('www-authenticate');
      if (wwwAuth) {
        return wwwAuth;
      }
    } catch (error) {
      if (signal?.aborted && discoveryTimedOut(signal)) throw error;
      if (error instanceof DestinationGuardError) throw error;
      // try next method
    }
  }

  return null;
}

function parseResourceMetadataUrl(wwwAuthenticate: string): string | null {
  const match = wwwAuthenticate.match(/resource_metadata="([^"]+)"/i);
  return match?.[1] ?? null;
}

export async function discoverMcpOAuthRequirements(
  serviceUrl: string,
  options?: McpOAuthDiscoveryOptions,
): Promise<McpOAuthDiscovery> {
  const signal = beginMcpDiscovery(options?.signal);
  const oauth: McpOAuthDiscovery = { required: false };

  try {
    for (const candidate of protectedResourceCandidates(serviceUrl)) {
      if (signal.aborted) break;
      const data = await fetchJson(candidate, signal);
      if (data && typeof data === 'object') {
        return resolveFromProtectedResource(serviceUrl, data as ProtectedResourceMetadata, signal);
      }
    }

    if (signal.aborted) {
      return discoveryTimedOut(signal) ? discoveryTimeoutResult() : oauth;
    }

    const parsed = new URL(serviceUrl);
    const asData = await fetchAuthorizationServerMetadata(parsed.origin, signal);
    if (asData?.authorization_endpoint) {
      return finalizeOAuthDiscovery(serviceUrl, {
        required: true,
        issuer: asData.issuer,
        authorizationUrl: asData.authorization_endpoint,
        tokenUrl: asData.token_endpoint,
        scopesSupported: asData.scopes_supported ?? [],
        supportsDynamicRegistration: Boolean(asData.registration_endpoint),
      });
    }

    if (signal.aborted) {
      return discoveryTimedOut(signal) ? discoveryTimeoutResult() : oauth;
    }

    const wwwAuth = await probeWwwAuthenticate(serviceUrl, signal);
    if (wwwAuth) {
      const resourceMetadataUrl = parseResourceMetadataUrl(wwwAuth);
      if (resourceMetadataUrl) {
        const data = await fetchJson(resourceMetadataUrl, signal);
        if (data && typeof data === 'object') {
          return resolveFromProtectedResource(serviceUrl, data as ProtectedResourceMetadata, signal);
        }
      }

      if (wwwAuth.toLowerCase().includes('oauth') || wwwAuth.toLowerCase().includes('bearer')) {
        return finalizeOAuthDiscovery(serviceUrl, { required: true });
      }
    }
  } catch (error) {
    if (signal.aborted && discoveryTimedOut(signal)) {
      return discoveryTimeoutResult();
    }
    oauth.error = error instanceof Error ? error.message : 'OAuth detection failed';
  }

  if (signal.aborted && discoveryTimedOut(signal)) {
    return discoveryTimeoutResult();
  }

  return oauth;
}

export { MCP_DISCOVERY_TIMEOUT_ERROR };