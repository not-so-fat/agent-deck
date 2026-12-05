import { discoverMcpOAuthRequirements, MCP_DISCOVERY_TIMEOUT_ERROR } from '../lib/mcp-oauth-discovery';
import { beginMcpDiscovery } from '../lib/mcp-discovery-budget';
import { guardedFetch } from '../lib/destination-guard';

interface MCPDiscoveryResult {
  success: boolean;
  transport_type: string;
  url: string;
  tools_count: number;
  tools: any[];
  capabilities: {
    supports_tool_discovery: boolean;
    supports_tool_calling: boolean;
  };
  oauth: {
    required: boolean;
    resourceName?: string;
    issuer?: string;
    authorizationUrl?: string;
    tokenUrl?: string;
    scopesSupported?: string[];
    bearerMethodsSupported?: string[];
    provider?: string;
    supportsDynamicRegistration?: boolean;
    error?: string;
  };
  health: string;
  error: string | null;
}

export type McpDiscoveryServiceOptions = {
  signal?: AbortSignal;
};

export class MCPDiscoveryService {
  async discoverService(
    url: string,
    options?: McpDiscoveryServiceOptions,
  ): Promise<MCPDiscoveryResult> {
    const signal = beginMcpDiscovery(options?.signal);
    const result: MCPDiscoveryResult = {
      success: false,
      transport_type: 'http',
      url,
      tools_count: 0,
      tools: [],
      capabilities: {
        supports_tool_discovery: false,
        supports_tool_calling: false,
      },
      oauth: {
        required: false,
      },
      health: 'unknown',
      error: null,
    };

    try {
      const oauthInfo = await this.detectOAuthRequirements(url, signal);
      result.oauth = oauthInfo;

      if (oauthInfo.error === MCP_DISCOVERY_TIMEOUT_ERROR) {
        result.error = MCP_DISCOVERY_TIMEOUT_ERROR;
        return result;
      }

      if (oauthInfo.required) {
        result.success = true;
        result.health = 'oauth_required';
        return result;
      }

      if (signal.aborted) {
        result.error = MCP_DISCOVERY_TIMEOUT_ERROR;
        return result;
      }

      const basicResult = await this.tryBasicDiscovery(url, signal);
      if (basicResult.error === MCP_DISCOVERY_TIMEOUT_ERROR) {
        return { ...basicResult, oauth: oauthInfo };
      }
      return { ...basicResult, oauth: oauthInfo };
    } catch (error) {
      result.error = error instanceof Error ? error.message : 'Unknown error';
      return result;
    }
  }

  private async tryBasicDiscovery(url: string, signal: AbortSignal): Promise<MCPDiscoveryResult> {
    const result: MCPDiscoveryResult = {
      success: false,
      transport_type: 'http',
      url,
      tools_count: 0,
      tools: [],
      capabilities: {
        supports_tool_discovery: false,
        supports_tool_calling: false,
      },
      oauth: {
        required: false,
      },
      health: 'unknown',
      error: null,
    };

    if (signal.aborted) {
      result.error = MCP_DISCOVERY_TIMEOUT_ERROR;
      return result;
    }

    try {
      const response = await guardedFetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json, text/event-stream',
        },
        signal,
      });

      if (response.ok) {
        result.success = true;
        result.health = 'healthy';
        result.capabilities.supports_tool_discovery = true;
        result.capabilities.supports_tool_calling = true;
      } else {
        result.error = `HTTP ${response.status}: ${response.statusText}`;
      }
    } catch (error) {
      if (signal.aborted) {
        result.error = MCP_DISCOVERY_TIMEOUT_ERROR;
      } else {
        result.error = error instanceof Error ? error.message : 'Connection failed';
      }
    }

    return result;
  }

  private async detectOAuthRequirements(
    url: string,
    signal: AbortSignal,
  ): Promise<MCPDiscoveryResult['oauth']> {
    return discoverMcpOAuthRequirements(url, { signal });
  }
}