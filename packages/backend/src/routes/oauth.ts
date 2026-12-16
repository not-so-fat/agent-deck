import { FastifyInstance, FastifyReply } from 'fastify';
import { 
  ApiResponse,
  OAuthDiscoveryResult,
  OAuthToken
} from '@agent-deck/shared';
import { resolveDashboardOrigin } from '../lib/paths';
import { getOAuthSetupInfo, startOAuthConnect } from '../services/oauth-connect-service';
import { isGoogleMcpServiceUrl } from '../services/google-oauth-config';
import { hostSkippedErrorMessage } from '../services/host-services';

interface OAuthFlowRequest {
  Params: { serviceId: string };
  Querystring: { redirectUri: string };
}

interface OAuthCallbackRequest {
  Params: { serviceId: string };
  Querystring: { code: string; state: string };
}

interface OAuthRefreshRequest {
  Params: { serviceId: string };
  Body: { refreshToken: string };
}

interface ServiceIdRequest {
  Params: { serviceId: string };
}

interface OAuthConnectRequest {
  Params: { serviceId: string };
  Body: { clientId?: string; clientSecret?: string };
}

export async function registerOAuthRoutes(fastify: FastifyInstance) {
  // NOT-1114 repair: a host-skipped service (host-services.json) must receive
  // no network traffic from this host — not even via the dashboard details
  // modal, which auto-fires discovery and polls OAuth status on open. The
  // ID-aware routes below fail fast (or answer from local vault state)
  // instead of discovering/refreshing against the skipped service.
  const isSkippedService = (service: { id: string; hostSkipped?: boolean }): boolean =>
    service.hostSkipped === true ||
    fastify.serviceManager?.isHostSkipped(service.id) === true;

  const rejectIfHostSkipped = async (
    reply: FastifyReply,
    serviceId: string,
  ): Promise<boolean> => {
    const service = await fastify.db.getService(serviceId);
    if (!service || !isSkippedService(service)) {
      return false;
    }
    const response: ApiResponse = {
      success: false,
      error: hostSkippedErrorMessage(service.name),
      data: { hostSkipped: true },
    };
    reply.status(400).send(response);
    return true;
  };

  // Discover OAuth configuration for a service
  fastify.get<ServiceIdRequest>('/:serviceId/discover', async (request, reply) => {
    try {
      const service = await fastify.db.getService(request.params.serviceId);
      if (!service) {
        const response: ApiResponse = {
          success: false,
          error: 'Service not found',
        };
        
        return reply.status(404).send(response);
      }

      if (isSkippedService(service)) {
        const skippedResponse: ApiResponse = {
          success: false,
          error: hostSkippedErrorMessage(service.name),
          data: { hostSkipped: true },
        };
        return reply.status(400).send(skippedResponse);
      }

      const discovery = await fastify.oauthManager.discoverOAuth(service.url);
      
      const response: ApiResponse<OAuthDiscoveryResult> = {
        success: true,
        data: discovery,
      };
      
      return reply.send(response);
    } catch (error) {
      const response: ApiResponse = {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
      
      return reply.status(500).send(response);
    }
  });

  // OAuth setup guide + discovery for a service
  fastify.get<ServiceIdRequest>('/:serviceId/setup', async (request, reply) => {
    if (await rejectIfHostSkipped(reply, request.params.serviceId)) {
      return reply;
    }
    try {
      const { guide, discovery, savedOAuthClientId, hasStoredClientSecret, hasSavedCredentials } =
        await getOAuthSetupInfo(fastify.db, request.params.serviceId, fastify.oauthClientSecretVault);
      const response: ApiResponse = {
        success: true,
        data: {
          guide,
          oauth: discovery.oauth,
          savedOAuthClientId,
          hasStoredClientSecret,
          hasSavedCredentials,
        },
      };
      return reply.send(response);
    } catch (error) {
      const response: ApiResponse = {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
      return reply.status(400).send(response);
    }
  });

  // Connect OAuth (auto-register or manual client credentials)
  fastify.post<OAuthConnectRequest>('/:serviceId/connect', async (request, reply) => {
    if (await rejectIfHostSkipped(reply, request.params.serviceId)) {
      return reply;
    }
    try {
      const result = await startOAuthConnect(
        fastify.db,
        fastify.oauthManager,
        fastify.oauthClientSecretVault,
        request.params.serviceId,
        request.body ?? {},
        { storeWriter: fastify.storeWriter },
      );

      if (!result.success) {
        const response: ApiResponse = {
          success: false,
          error: result.error,
          data: {
            needsCredentials: result.needsCredentials,
            setupMode: result.setupMode,
            guide: result.guide,
          },
        };
        return reply.status(result.needsCredentials || result.setupMode === 'unavailable' ? 400 : 400).send(response);
      }

      const response: ApiResponse = {
        success: true,
        data: {
          authorizationUrl: result.authorizationUrl,
          state: result.state,
          mode: result.mode,
        },
      };
      return reply.send(response);
    } catch (error) {
      const response: ApiResponse = {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
      return reply.status(400).send(response);
    }
  });

  // Auto-register OAuth application and initiate flow (legacy alias)
  fastify.post<OAuthConnectRequest>('/:serviceId/auto-setup', async (request, reply) => {
    if (await rejectIfHostSkipped(reply, request.params.serviceId)) {
      return reply;
    }
    try {
      const result = await startOAuthConnect(
        fastify.db,
        fastify.oauthManager,
        fastify.oauthClientSecretVault,
        request.params.serviceId,
        request.body ?? {},
        { storeWriter: fastify.storeWriter },
      );

      if (!result.success) {
        const response: ApiResponse = {
          success: false,
          error: result.error,
          data: {
            needsCredentials: result.needsCredentials,
            setupMode: result.setupMode,
            guide: result.guide,
          },
        };
        return reply.status(400).send(response);
      }

      const response: ApiResponse = {
        success: true,
        data: {
          authorizationUrl: result.authorizationUrl,
          state: result.state,
          mode: result.mode,
          message: 'OAuth application registered and authorization flow initiated',
        },
      };
      return reply.send(response);
    } catch (error) {
      const response: ApiResponse = {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
      return reply.status(400).send(response);
    }
  });

  // Initiate OAuth flow (existing endpoint)
  fastify.get<OAuthFlowRequest>('/:serviceId/authorize', async (request, reply) => {
    try {
      const { authorizationUrl, state } = await fastify.oauthManager.initiateOAuthFlow({
        serviceId: request.params.serviceId,
        redirectUri: request.query.redirectUri,
      });
      
      const response: ApiResponse = {
        success: true,
        data: {
          authorizationUrl,
          state,
        },
      };
      
      return reply.send(response);
    } catch (error) {
      const response: ApiResponse = {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
      
      return reply.status(400).send(response);
    }
  });

  // Handle OAuth callback (generic endpoint for all services)
  fastify.get('/callback', async (request, reply) => {
    try {
      const { code, state } = request.query as { code: string; state: string };
      
      if (!code || !state) {
        const response: ApiResponse = {
          success: false,
          error: 'Missing authorization code or state parameter',
        };
        return reply.status(400).send(response);
      }

      // Extract service ID from state using OAuth manager's state mapping
      const serviceId = fastify.oauthManager.getOAuthState(state);
      
      if (!serviceId) {
        const response: ApiResponse = {
          success: false,
          error: 'Invalid or expired OAuth state',
        };
        return reply.status(400).send(response);
      }

      await fastify.oauthManager.handleOAuthCallback({
        serviceId,
        code,
        state,
      });

      try {
        await fastify.serviceManager.discoverServiceTools(serviceId);
        fastify.broadcastServiceUpdate({
          serviceId,
          health: 'healthy',
          isConnected: true,
          lastPing: new Date().toISOString(),
        });
      } catch (error) {
        fastify.log.warn(`OAuth succeeded but post-auth tool discovery failed for ${serviceId}: ${error}`);
        fastify.broadcastServiceUpdate({
          serviceId,
          health: 'unknown',
          isConnected: false,
          lastPing: new Date().toISOString(),
        });
      }

      const dashboardOrigin = resolveDashboardOrigin();
      return reply.redirect(`${dashboardOrigin}/oauth/callback?success=true&serviceId=${serviceId}`);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'OAuth callback failed';
      const dashboardOrigin = resolveDashboardOrigin();
      return reply.redirect(
        `${dashboardOrigin}/oauth/callback?success=false&error=${encodeURIComponent(errorMessage)}`,
      );
    }
  });

  // Handle OAuth callback (legacy endpoint with service ID)
  fastify.get<OAuthCallbackRequest>('/:serviceId/callback', async (request, reply) => {
    try {
      const token = await fastify.oauthManager.handleOAuthCallback({
        serviceId: request.params.serviceId,
        code: request.query.code,
        state: request.query.state,
      });
      
      const response: ApiResponse<OAuthToken> = {
        success: true,
        data: token,
        message: 'OAuth authentication successful',
      };
      
      return reply.send(response);
    } catch (error) {
      const response: ApiResponse = {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
      
      return reply.status(400).send(response);
    }
  });

  // Refresh OAuth token
  fastify.post<OAuthRefreshRequest>('/:serviceId/refresh', async (request, reply) => {
    if (await rejectIfHostSkipped(reply, request.params.serviceId)) {
      return reply;
    }
    try {
      const token = await fastify.oauthManager.refreshOAuthToken({
        serviceId: request.params.serviceId,
        refreshToken: request.body.refreshToken,
      });
      
      const response: ApiResponse<OAuthToken> = {
        success: true,
        data: token,
        message: 'OAuth token refreshed successfully',
      };
      
      return reply.send(response);
    } catch (error) {
      const response: ApiResponse = {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
      
      return reply.status(400).send(response);
    }
  });

  // Get OAuth status for a service
  fastify.get<ServiceIdRequest>('/:serviceId/status', async (request, reply) => {
    try {
      const service = await fastify.db.getService(request.params.serviceId);
      if (!service) {
        const response: ApiResponse = {
          success: false,
          error: 'Service not found',
        };
        
        return reply.status(404).send(response);
      }

      const serviceId = request.params.serviceId;

      if (isSkippedService(service)) {
        // NOT-1114 repair: answer from local vault/DB state only. The normal
        // path below calls getValidAccessToken, which refreshes an expired
        // token over the network — exactly what a skipped host must never do,
        // and the modal polls this route every 2s while unauthenticated.
        const skippedHasToken = await fastify.oauthManager.hasOAuthTokens(serviceId);
        const skippedHasRefreshToken =
          await fastify.oauthManager.hasRefreshToken(serviceId);
        const skippedIsExpired = await fastify.oauthManager.isTokenExpired(serviceId);
        const skippedAuthStatus =
          await fastify.oauthManager.getOAuthAuthState(serviceId);
        const skippedResponse: ApiResponse = {
          success: true,
          data: {
            hasToken: skippedHasToken,
            isExpired: skippedIsExpired,
            authenticated: skippedHasToken && !skippedIsExpired,
            hasRefreshToken: skippedHasRefreshToken,
            refreshFailed: false,
            expiresAt: service.oauthTokenExpiresAt,
            authState: skippedAuthStatus.authState,
            reason: skippedAuthStatus.reason,
            hostSkipped: true,
          },
        };
        return reply.send(skippedResponse);
      }

      const hasToken = await fastify.oauthManager.hasOAuthTokens(serviceId);
      const hasRefreshToken = await fastify.oauthManager.hasRefreshToken(serviceId);
      let refreshFailed = false;

      if (hasToken) {
        const accessToken = await fastify.oauthManager.getValidAccessToken(serviceId);
        if (!accessToken && hasRefreshToken) {
          refreshFailed = true;
        }
      }

      const refreshedService = await fastify.db.getService(serviceId);
      const isExpired = await fastify.oauthManager.isTokenExpired(serviceId);
      const authenticated = hasToken && !isExpired && !refreshFailed;
      // NOT-654: read after the refresh attempt above, so a revoked grant
      // discovered by this very call is already reflected.
      const authStatus = await fastify.oauthManager.getOAuthAuthState(serviceId);
      if (
        authStatus.authState === 'needs_reconnect' &&
        isGoogleMcpServiceUrl(service.url)
      ) {
        // This read may itself have persisted the rejection (the refresh
        // attempt above), and the background refresher skips
        // `needs_reconnect` cards — so reconcile into `unhealthy` health
        // here, or a stale `healthy` row would never be repaired.
        // Non-Google cards are untouched in this ticket.
        await fastify.serviceManager.markOAuthNeedsReconnect(serviceId);
      }

      const response: ApiResponse = {
        success: true,
        data: {
          hasToken,
          isExpired,
          authenticated,
          hasRefreshToken,
          refreshFailed,
          expiresAt: refreshedService?.oauthTokenExpiresAt ?? service.oauthTokenExpiresAt,
          authState: authStatus.authState,
          reason: authStatus.reason,
        },
      };
      
      return reply.send(response);
    } catch (error) {
      const response: ApiResponse = {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
      
      return reply.status(500).send(response);
    }
  });
}
