import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as iconResolver from './icon-resolver';
import { ServiceManager } from './service-manager';
import { DatabaseManager } from '../models/database';
import { MCPClientManager } from './mcp-client-manager';
import { OAuthManager } from './oauth-manager';
import { CreateServiceInput, ServiceCallInput } from '@agent-deck/shared';
import { FileStoreWriter } from '../store/writer';
import { DestinationGuardError } from '../lib/destination-guard';

// Mock the managers
vi.mock('../models/database');
vi.mock('./mcp-client-manager');
vi.mock('./oauth-manager');
vi.mock('./icon-resolver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./icon-resolver')>();
  return {
    ...actual,
    cacheIconForService: vi.fn().mockResolvedValue({ iconPath: null, source: null, domain: null }),
    resolveIconForUrl: vi.fn().mockResolvedValue(null),
    withStagedServiceIcon: vi.fn().mockResolvedValue('/tmp/icon.ico'),
    serviceIconFileExists: vi.fn().mockResolvedValue(false),
  };
});

describe('ServiceManager', () => {
  let serviceManager: ServiceManager;
  let mockDbManager: any;
  let mockMCPClientManager: any;
  let mockOAuthManager: any;
  let mockStoreWriter: FileStoreWriter;

  beforeEach(() => {
    // Reset mocks
    vi.clearAllMocks();

    // Create mock instances
    mockDbManager = {
      createService: vi.fn(),
      getService: vi.fn(),
      getAllServices: vi.fn().mockResolvedValue([]),
      updateService: vi.fn(),
      deleteService: vi.fn(),
      updateServiceStatus: vi.fn().mockResolvedValue(undefined),
      getPlaybooksDependingOnService: vi.fn().mockResolvedValue([]),
      listDeckIdsForService: vi.fn().mockResolvedValue([]),
    };

    mockMCPClientManager = {
      discoverTools: vi.fn(),
      callTool: vi.fn(),
      invalidateClient: vi.fn(),
    };

    mockOAuthManager = {
      discoverOAuth: vi.fn(),
      initiateOAuthFlow: vi.fn(),
      handleOAuthCallback: vi.fn(),
      refreshOAuthToken: vi.fn(),
    };
    mockStoreWriter = {
      writeService: vi.fn(),
      deleteService: vi.fn(),
      touchHash: vi.fn(),
    } as unknown as FileStoreWriter;

    // Mock the constructors
    vi.mocked(DatabaseManager).mockImplementation(() => mockDbManager);
    vi.mocked(MCPClientManager).mockImplementation(() => mockMCPClientManager);
    vi.mocked(OAuthManager).mockImplementation(() => mockOAuthManager);

    serviceManager = new ServiceManager(
      mockDbManager,
      mockMCPClientManager,
      mockOAuthManager,
      {
        set: vi.fn(),
        get: vi.fn(),
        has: vi.fn(),
        delete: vi.fn(),
      } as unknown as import('../vault/oauth-client-secret-vault').OAuthClientSecretVault,
      undefined,
      mockStoreWriter,
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('Service CRUD Operations', () => {
    it('should create a service', async () => {
      const serviceInput: CreateServiceInput = {
        name: 'Test Service',
        type: 'mcp',
        url: 'https://example.com',
        description: 'A test service',
        cardColor: '#ff0000',
      };

      const expectedService = {
        id: '123e4567-e89b-12d3-a456-426614174000',
        ...serviceInput,
        health: 'unknown',
        isConnected: false,
        registeredAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      mockDbManager.createService.mockResolvedValue(expectedService);
      mockOAuthManager.discoverOAuth.mockResolvedValue({ hasOAuth: false });

      const result = await serviceManager.createService(serviceInput);

      expect(mockDbManager.createService).toHaveBeenCalledWith(serviceInput);
      expect(result).toEqual(expectedService);
    });

    it('rejects a blocked destination before registering the service in hosted mode', async () => {
      vi.stubEnv('AGENT_DECK_HOSTED_MODE', '1');
      vi.stubEnv('AGENT_DECK_ALLOW_PRIVATE_DESTINATIONS', '');

      await expect(
        serviceManager.createService({
          name: 'Metadata',
          type: 'mcp',
          url: 'http://169.254.169.254/mcp',
          cardColor: '#ff0000',
        }),
      ).rejects.toMatchObject({ category: 'metadata' });
      expect(mockDbManager.createService).not.toHaveBeenCalled();
    });

    it('should get a service by ID', async () => {
      const serviceId = '123e4567-e89b-12d3-a456-426614174000';
      const expectedService = {
        id: serviceId,
        name: 'Test Service',
        type: 'mcp',
        url: 'https://example.com',
      };

      mockDbManager.getService.mockResolvedValue(expectedService);

      const result = await serviceManager.getService(serviceId);

      expect(mockDbManager.getService).toHaveBeenCalledWith(serviceId);
      expect(result).toEqual(expectedService);
    });

    it('should get all services', async () => {
      const expectedServices = [
        {
          id: '123e4567-e89b-12d3-a456-426614174001',
          name: 'Service 1',
          type: 'mcp',
          url: 'https://service1.com',
          iconUrl: '/api/services/123e4567-e89b-12d3-a456-426614174001/icon',
        },
        {
          id: '123e4567-e89b-12d3-a456-426614174002',
          name: 'Service 2',
          type: 'a2a',
          url: 'https://service2.com',
          iconUrl: '/api/services/123e4567-e89b-12d3-a456-426614174002/icon',
        },
      ];

      mockDbManager.getAllServices.mockResolvedValue(expectedServices);

      const result = await serviceManager.getAllServices();

      expect(mockDbManager.getAllServices).toHaveBeenCalled();
      expect(result).toEqual(expectedServices);
    });

    it('returns stored rows without awaiting icon backfill (NOT-761)', async () => {
      const service = {
        id: '123e4567-e89b-12d3-a456-426614174001',
        name: 'Linear',
        type: 'mcp',
        url: 'https://mcp.linear.app/mcp',
      };

      mockDbManager.getAllServices.mockResolvedValue([service]);
      mockDbManager.getService.mockImplementation(async (id: string) =>
        id === service.id ? service : null,
      );
      vi.mocked(iconResolver.resolveIconForUrl).mockImplementation(
        () => new Promise(() => {}),
      );

      const started = Date.now();
      const result = await serviceManager.getAllServices();
      const elapsed = Date.now() - started;

      expect(elapsed).toBeLessThan(1_000);
      expect(result).toEqual([service]);
      expect(serviceManager.iconBackfillInFlightCount()).toBe(1);
    });

    it('does not schedule backfill when icon file already exists (NOT-761)', async () => {
      const service = {
        id: '123e4567-e89b-12d3-a456-426614174001',
        name: 'Linear',
        type: 'mcp',
        url: 'https://mcp.linear.app/mcp',
        iconUrl: '/api/services/123e4567-e89b-12d3-a456-426614174001/icon',
      };

      mockDbManager.getAllServices.mockResolvedValue([service]);
      vi.mocked(iconResolver.serviceIconFileExists).mockResolvedValue(true);

      await serviceManager.getAllServices();
      await new Promise((resolve) => setImmediate(resolve));

      expect(iconResolver.resolveIconForUrl).not.toHaveBeenCalled();
    });

    it('does not schedule backfill for an explicit external iconUrl (NOT-761)', async () => {
      const service = {
        id: '123e4567-e89b-12d3-a456-426614174001',
        name: 'Linear',
        type: 'mcp',
        url: 'https://mcp.linear.app/mcp',
        iconUrl: 'https://cdn.example.com/linear.png',
      };

      mockDbManager.getAllServices.mockResolvedValue([service]);

      await serviceManager.getAllServices();
      await new Promise((resolve) => setImmediate(resolve));

      expect(iconResolver.resolveIconForUrl).not.toHaveBeenCalled();
      expect(iconResolver.withStagedServiceIcon).not.toHaveBeenCalled();
    });

    it('should update a service', async () => {
      const serviceId = '123e4567-e89b-12d3-a456-426614174000';
      const updateInput = {
        name: 'Updated Service',
        description: 'Updated description',
      };

      const expectedService = {
        id: serviceId,
        ...updateInput,
        type: 'mcp',
        url: 'https://example.com',
      };

      mockDbManager.updateService.mockResolvedValue(expectedService);

      const result = await serviceManager.updateService(serviceId, updateInput);

      expect(mockDbManager.updateService).toHaveBeenCalledWith(serviceId, updateInput);
      expect(result).toEqual(expectedService);
      expect(mockMCPClientManager.invalidateClient).not.toHaveBeenCalled();
    });

    it('invalidates cached MCP client when headers are updated on a remote mcp service', async () => {
      const serviceId = '123e4567-e89b-12d3-a456-426614174000';
      const updateInput = {
        headers: { Authorization: 'Bearer new-token' },
      };
      const expectedService = {
        id: serviceId,
        name: 'Test Service',
        type: 'mcp' as const,
        url: 'https://example.com',
        headers: updateInput.headers,
      };

      mockDbManager.updateService.mockResolvedValue(expectedService);

      const result = await serviceManager.updateService(serviceId, updateInput);

      expect(result).toEqual(expectedService);
      expect(mockMCPClientManager.invalidateClient).toHaveBeenCalledWith(serviceId);
    });

    it('does not invalidate MCP client when headers update a local-mcp service', async () => {
      const serviceId = '123e4567-e89b-12d3-a456-426614174000';
      const updateInput = {
        headers: { Authorization: 'Bearer new-token' },
      };
      mockDbManager.updateService.mockResolvedValue({
        id: serviceId,
        name: 'Local',
        type: 'local-mcp',
        url: 'local://test',
        headers: updateInput.headers,
      });

      await serviceManager.updateService(serviceId, updateInput);

      expect(mockMCPClientManager.invalidateClient).not.toHaveBeenCalled();
    });

    it('should delete a service', async () => {
      const serviceId = '123e4567-e89b-12d3-a456-426614174000';
      mockDbManager.getService.mockResolvedValue({
        id: serviceId,
        name: 'Test Service',
        type: 'mcp',
        url: 'https://example.com',
      });
      mockDbManager.deleteService.mockResolvedValue(true);

      const result = await serviceManager.deleteService(serviceId);

      expect(mockDbManager.deleteService).toHaveBeenCalledWith(serviceId);
      expect(result).toBe(true);
    });
  });

  describe('Service Discovery', () => {
    it('should discover tools for MCP service', async () => {
      const serviceId = '123e4567-e89b-12d3-a456-426614174000';
      const service = {
        id: serviceId,
        name: 'Test Service',
        type: 'mcp',
        url: 'https://example.com',
      };

      const expectedTools = [
        {
          name: 'testTool',
          description: 'A test tool',
          inputSchema: { type: 'object' },
          enabled: true,
        },
      ];

      mockDbManager.getService.mockResolvedValue(service);
      mockMCPClientManager.discoverTools.mockResolvedValue([
        {
          name: 'testTool',
          description: 'A test tool',
          inputSchema: { type: 'object' },
        },
      ]);

      const result = await serviceManager.discoverServiceTools(serviceId);

      expect(mockDbManager.getService).toHaveBeenCalledWith(serviceId);
      expect(mockMCPClientManager.discoverTools).toHaveBeenCalledWith({ ...service, headers: {} });
      expect(result).toEqual(expectedTools);
    });

    it('invalidates cached MCP client when discovery fails', async () => {
      const serviceId = '123e4567-e89b-12d3-a456-426614174000';
      const service = {
        id: serviceId,
        name: 'Test Service',
        type: 'mcp',
        url: 'https://example.com',
      };

      mockDbManager.getService.mockResolvedValue(service);
      mockMCPClientManager.discoverTools.mockRejectedValue(new Error('Connection failed'));
      mockDbManager.updateServiceStatus.mockResolvedValue(true);

      const result = await serviceManager.discoverServiceTools(serviceId);

      expect(mockMCPClientManager.invalidateClient).toHaveBeenCalledWith(serviceId);
      expect(mockDbManager.updateServiceStatus).toHaveBeenCalledWith(serviceId, false, 'unhealthy');
      expect(result).toEqual({ success: false, error: 'Connection failed' });
    });

    it('should discover tools for A2A service', async () => {
      const serviceId = '123e4567-e89b-12d3-a456-426614174000';
      const service = {
        id: serviceId,
        name: 'Test Service',
        type: 'a2a',
        url: 'https://example.com',
      };

      const expectedTools = [
        {
          name: 'testTool',
          description: 'A test tool',
          inputSchema: { type: 'object' },
          enabled: true,
        },
      ];

      mockDbManager.getService.mockResolvedValue(service);
      // Mock fetch for A2A manifest
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ endpoints: { testTool: { description: 'A test tool', inputSchema: { type: 'object' } } } }),
      });

      const result = await serviceManager.discoverServiceTools(serviceId);

      expect(mockDbManager.getService).toHaveBeenCalledWith(serviceId);
      expect(result).toEqual(expectedTools);
    });

    it('should return error for non-existent service', async () => {
      const serviceId = '123e4567-e89b-12d3-a456-426614174000';
      mockDbManager.getService.mockResolvedValue(null);

      const result = await serviceManager.discoverServiceTools(serviceId);

      expect(result).toEqual({
        success: false,
        error: 'Service not found',
      });
    });
  });

  describe('MCP retry with fresh client (NOT-511)', () => {
    const serviceId = '123e4567-e89b-12d3-a456-426614174000';
    const service = {
      id: serviceId,
      name: 'Test Service',
      type: 'mcp',
      url: 'https://example.com',
    };

    it('returns tools and ends healthy when discovery retry succeeds', async () => {
      mockDbManager.getService.mockResolvedValue(service);
      mockMCPClientManager.discoverTools
        .mockRejectedValueOnce(new Error('token expired'))
        .mockResolvedValueOnce([
          {
            name: 'testTool',
            description: 'A test tool',
            inputSchema: { type: 'object' },
          },
        ]);

      const result = await serviceManager.discoverServiceTools(serviceId);

      expect(result).toEqual([
        {
          name: 'testTool',
          description: 'A test tool',
          inputSchema: { type: 'object' },
          enabled: true,
        },
      ]);
      expect(mockMCPClientManager.discoverTools).toHaveBeenCalledTimes(2);
      expect(mockMCPClientManager.invalidateClient).toHaveBeenCalledTimes(1);
      expect(mockMCPClientManager.invalidateClient).toHaveBeenCalledWith(serviceId);
      expect(mockDbManager.updateServiceStatus).toHaveBeenCalledWith(serviceId, true, 'healthy');
    });

    it('marks unhealthy after two failed discovery attempts with unchanged error shape', async () => {
      mockDbManager.getService.mockResolvedValue(service);
      mockMCPClientManager.discoverTools.mockRejectedValue(new Error('Connection failed'));

      const result = await serviceManager.discoverServiceTools(serviceId);

      expect(mockMCPClientManager.discoverTools).toHaveBeenCalledTimes(2);
      expect(mockDbManager.updateServiceStatus).toHaveBeenCalledWith(serviceId, false, 'unhealthy');
      expect(result).toEqual({ success: false, error: 'Connection failed' });
    });

    it('returns the result and ends healthy when a tool call retry succeeds', async () => {
      const callInput: ServiceCallInput = {
        serviceId,
        toolName: 'testTool',
        arguments: { param1: 'value1' },
      };
      mockDbManager.getService.mockResolvedValue(service);
      mockMCPClientManager.callTool
        .mockRejectedValueOnce(new Error('token expired'))
        .mockResolvedValueOnce({ result: 'success' });

      const result = await serviceManager.callServiceTool(callInput);

      expect(result).toEqual({ success: true, result: { result: 'success' } });
      expect(mockMCPClientManager.callTool).toHaveBeenCalledTimes(2);
      expect(mockMCPClientManager.invalidateClient).toHaveBeenCalledTimes(1);
      expect(mockDbManager.updateServiceStatus).toHaveBeenCalledWith(serviceId, true, 'healthy');
    });

    it('marks unhealthy after two failed tool calls with unchanged error shape', async () => {
      const callInput: ServiceCallInput = {
        serviceId,
        toolName: 'get_page',
        arguments: {},
      };
      mockDbManager.getService.mockResolvedValue({
        ...service,
        name: 'Docmost',
        url: 'https://docmost.example.com/mcp',
      });
      mockMCPClientManager.callTool.mockRejectedValue(
        new Error('Failed to connect to MCP service: SSE error: Invalid content type, expected "text/event-stream"'),
      );

      const result = await serviceManager.callServiceTool(callInput);

      expect(mockMCPClientManager.callTool).toHaveBeenCalledTimes(2);
      expect(mockDbManager.updateServiceStatus).toHaveBeenCalledWith(serviceId, false, 'unhealthy');
      expect(result).toEqual({
        success: false,
        error: 'Failed to call tool',
        error_code: 'MCP_TRANSPORT_ERROR',
        details: {
          service_id: serviceId,
          service_name: 'Docmost',
          remote_url: 'https://docmost.example.com/mcp',
          tool_name: 'get_page',
          cause: 'Failed to connect to MCP service: SSE error: Invalid content type, expected "text/event-stream"',
          phase: 'callTool',
        },
        serviceName: 'Docmost',
        toolName: 'get_page',
      });
    });

    it('retries discovery for an OAuth service that still holds a token', async () => {
      mockDbManager.getService.mockResolvedValue({
        ...service,
        oauthClientId: 'linear-client',
        oauthHasToken: true,
      });
      mockMCPClientManager.discoverTools
        .mockRejectedValueOnce(new Error('expired access token'))
        .mockResolvedValueOnce([
          {
            name: 'testTool',
            description: 'A test tool',
            inputSchema: { type: 'object' },
          },
        ]);

      const result = await serviceManager.discoverServiceTools(serviceId);

      expect(mockMCPClientManager.discoverTools).toHaveBeenCalledTimes(2);
      expect(mockMCPClientManager.invalidateClient).toHaveBeenCalledTimes(1);
      expect(mockDbManager.updateServiceStatus).toHaveBeenCalledWith(serviceId, true, 'healthy');
      expect(result).toEqual([
        {
          name: 'testTool',
          description: 'A test tool',
          inputSchema: { type: 'object' },
          enabled: true,
        },
      ]);
    });

    it('does not retry discovery for an OAuth service with no token at all', async () => {
      mockDbManager.getService.mockResolvedValue({
        ...service,
        oauthClientId: 'linear-client',
        oauthHasToken: false,
      });
      mockMCPClientManager.discoverTools.mockRejectedValue(new Error('No access token'));

      const result = await serviceManager.discoverServiceTools(serviceId);

      expect(mockMCPClientManager.discoverTools).toHaveBeenCalledTimes(1);
      expect(mockMCPClientManager.invalidateClient).toHaveBeenCalledTimes(1);
      expect(mockDbManager.updateServiceStatus).toHaveBeenCalledWith(serviceId, false, 'unhealthy');
      expect(result).toEqual({ success: false, error: 'No access token' });
    });

    it('does not retry a tool call for an OAuth service with no token at all', async () => {
      const callInput: ServiceCallInput = {
        serviceId,
        toolName: 'testTool',
        arguments: {},
      };
      mockDbManager.getService.mockResolvedValue({
        ...service,
        oauthClientId: 'linear-client',
        oauthHasToken: false,
      });
      mockMCPClientManager.callTool.mockRejectedValue(new Error('No access token'));

      const result = await serviceManager.callServiceTool(callInput);

      expect(mockMCPClientManager.callTool).toHaveBeenCalledTimes(1);
      expect(mockDbManager.updateServiceStatus).toHaveBeenCalledWith(serviceId, false, 'unhealthy');
      expect(result.success).toBe(false);
      expect(result.error).toBe('Failed to call tool');
    });
  });

  describe('Service Call', () => {
    it('should call tool for MCP service', async () => {
      const serviceId = '123e4567-e89b-12d3-a456-426614174000';
      const service = {
        id: serviceId,
        name: 'Test Service',
        type: 'mcp',
        url: 'https://example.com',
      };

      const callInput: ServiceCallInput = {
        serviceId,
        toolName: 'testTool',
        arguments: { param1: 'value1' },
      };

      const expectedResult = {
        success: true,
        result: { result: 'success' },
      };

      mockDbManager.getService.mockResolvedValue(service);
      mockMCPClientManager.callTool.mockResolvedValue({ result: 'success' });

      const result = await serviceManager.callServiceTool(callInput);

      expect(mockDbManager.getService).toHaveBeenCalledWith(serviceId);
      expect(mockMCPClientManager.callTool).toHaveBeenCalledWith(
        { ...service, headers: {} },
        callInput.toolName,
        callInput.arguments
      );
      expect(result).toEqual(expectedResult);
    });

    it('should call tool for A2A service', async () => {
      const serviceId = '123e4567-e89b-12d3-a456-426614174000';
      const service = {
        id: serviceId,
        name: 'Test Service',
        type: 'a2a',
        url: 'https://example.com',
      };

      const callInput: ServiceCallInput = {
        serviceId,
        toolName: 'testTool',
        arguments: { param1: 'value1' },
      };

      const expectedResult = {
        success: true,
        result: { result: 'success' },
      };

      mockDbManager.getService.mockResolvedValue(service);
      // Mock fetch for A2A tool call
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ result: 'success' }),
      });

      const result = await serviceManager.callServiceTool(callInput);

      expect(mockDbManager.getService).toHaveBeenCalledWith(serviceId);
      expect(result).toEqual(expectedResult);
    });

    it('should return error for non-existent service', async () => {
      const serviceId = '123e4567-e89b-12d3-a456-426614174000';
      const callInput: ServiceCallInput = {
        serviceId,
        toolName: 'testTool',
        arguments: {},
      };

      mockDbManager.getService.mockResolvedValue(null);

      const result = await serviceManager.callServiceTool(callInput);

      expect(result).toEqual({
        success: false,
        error: 'Service not found',
      });
    });

    it('should return error for unsupported service type', async () => {
      const serviceId = '123e4567-e89b-12d3-a456-426614174000';
      const service = {
        id: serviceId,
        name: 'Test Service',
        type: 'unsupported' as any,
        url: 'https://example.com',
      };

      const callInput: ServiceCallInput = {
        serviceId,
        toolName: 'testTool',
        arguments: {},
      };

      mockDbManager.getService.mockResolvedValue(service);

      const result = await serviceManager.callServiceTool(callInput);

      expect(result).toEqual({
        success: false,
        error: 'Unsupported service type: unsupported',
      });
    });

    it('should surface in-band Slack file_not_found with Connect hint', async () => {
      const serviceId = '123e4567-e89b-12d3-a456-426614174000';
      const service = {
        id: serviceId,
        name: 'Slack',
        type: 'mcp',
        url: 'https://mcp.slack.com/mcp',
      };

      const callInput: ServiceCallInput = {
        serviceId,
        toolName: 'slack_read_file',
        arguments: { file_id: 'F123' },
      };

      mockDbManager.getService.mockResolvedValue(service);
      mockMCPClientManager.callTool.mockResolvedValue({
        isError: true,
        content: [{ type: 'text', text: 'execution_failed: file_not_found' }],
      });

      const result = await serviceManager.callServiceTool(callInput);

      expect(result.success).toBe(false);
      expect(result.error_code).toBe('MCP_TOOL_ERROR');
      expect(result.error).toBe('file_not_found');
      expect(result.details?.hint).toMatch(/Slack Connect/i);
      expect(mockMCPClientManager.invalidateClient).not.toHaveBeenCalled();
      expect(mockDbManager.updateServiceStatus).not.toHaveBeenCalled();
    });

    it('should propagate MCP tool errors with structured details', async () => {
      const serviceId = '123e4567-e89b-12d3-a456-426614174000';
      const service = {
        id: serviceId,
        name: 'Docmost',
        type: 'mcp',
        url: 'https://docmost.example.com/mcp',
      };

      const callInput: ServiceCallInput = {
        serviceId,
        toolName: 'get_page',
        arguments: {},
      };

      mockDbManager.getService.mockResolvedValue(service);
      mockMCPClientManager.callTool.mockRejectedValue(
        new Error('Failed to connect to MCP service: SSE error: Invalid content type, expected "text/event-stream"'),
      );

      const result = await serviceManager.callServiceTool(callInput);

      expect(mockMCPClientManager.invalidateClient).toHaveBeenCalledWith(serviceId);
      expect(mockDbManager.updateServiceStatus).toHaveBeenCalledWith(serviceId, false, 'unhealthy');
      expect(result).toEqual({
        success: false,
        error: 'Failed to call tool',
        error_code: 'MCP_TRANSPORT_ERROR',
        details: {
          service_id: serviceId,
          service_name: 'Docmost',
          remote_url: 'https://docmost.example.com/mcp',
          tool_name: 'get_page',
          cause: 'Failed to connect to MCP service: SSE error: Invalid content type, expected "text/event-stream"',
          phase: 'callTool',
        },
        serviceName: 'Docmost',
        toolName: 'get_page',
      });
    });

    it('returns only the block category when a proxy destination is denied', async () => {
      const serviceId = '123e4567-e89b-12d3-a456-426614174000';
      mockDbManager.getService.mockResolvedValue({
        id: serviceId,
        name: 'Legacy internal service',
        type: 'mcp',
        url: 'http://169.254.169.254/mcp',
      });
      mockMCPClientManager.callTool.mockRejectedValue(new DestinationGuardError('metadata'));

      const result = await serviceManager.callServiceTool({
        serviceId,
        toolName: 'read_metadata',
        arguments: {},
      });

      expect(result.details).toMatchObject({
        remote_url: 'blocked:metadata',
        cause: 'Blocked metadata destination in hosted mode',
      });
      expect(JSON.stringify(result)).not.toContain('169.254.169.254');
    });
  });

  describe('Service Health Check', () => {
    it('should check health for MCP service', async () => {
      const serviceId = '123e4567-e89b-12d3-a456-426614174000';
      const service = {
        id: serviceId,
        name: 'Test Service',
        type: 'mcp',
        url: 'https://example.com',
      };

      const expectedHealth = {
        success: true,
        health: 'healthy',
        isConnected: true,
      };

      mockDbManager.getService.mockResolvedValue(service);
      mockMCPClientManager.discoverTools.mockResolvedValue([]);
      mockDbManager.updateServiceStatus.mockResolvedValue(true);

      const result = await serviceManager.checkServiceHealth(serviceId);

      expect(mockDbManager.getService).toHaveBeenCalledWith(serviceId);
      expect(mockMCPClientManager.discoverTools).toHaveBeenCalledWith({ ...service, headers: {} });
      expect(mockDbManager.updateServiceStatus).toHaveBeenCalledWith(serviceId, true, 'healthy');
      expect(result).toEqual(expectedHealth);
    });

    it('should check health for A2A service', async () => {
      const serviceId = '123e4567-e89b-12d3-a456-426614174000';
      const service = {
        id: serviceId,
        name: 'Test Service',
        type: 'a2a',
        url: 'https://example.com',
      };

      const expectedHealth = {
        success: true,
        health: 'healthy',
        isConnected: true,
      };

      mockDbManager.getService.mockResolvedValue(service);
      mockDbManager.updateServiceStatus.mockResolvedValue(true);
      // Mock fetch for A2A manifest
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ endpoints: {} }),
      });

      const result = await serviceManager.checkServiceHealth(serviceId);

      expect(mockDbManager.getService).toHaveBeenCalledWith(serviceId);
      expect(mockDbManager.updateServiceStatus).toHaveBeenCalledWith(serviceId, true, 'healthy');
      expect(result).toEqual(expectedHealth);
    });

    it('should return error for non-existent service', async () => {
      const serviceId = '123e4567-e89b-12d3-a456-426614174000';
      mockDbManager.getService.mockResolvedValue(null);

      const result = await serviceManager.checkServiceHealth(serviceId);

      expect(result).toEqual({
        success: false,
        error: 'Service not found',
      });
    });

    it('should handle service discovery failure', async () => {
      const serviceId = '123e4567-e89b-12d3-a456-426614174000';
      const service = {
        id: serviceId,
        name: 'Test Service',
        type: 'mcp',
        url: 'https://example.com',
      };

      mockDbManager.getService.mockResolvedValue(service);
      mockMCPClientManager.discoverTools.mockRejectedValue(new Error('Connection failed'));
      mockDbManager.updateServiceStatus.mockResolvedValue(true);

      const result = await serviceManager.checkServiceHealth(serviceId);

      expect(mockDbManager.updateServiceStatus).toHaveBeenCalledWith(serviceId, false, 'unhealthy');
      expect(result).toEqual({
        success: true,
        health: 'unhealthy',
        isConnected: false,
      });
    });
  });

  describe('Google OAuth needs_reconnect health (NOT-654)', () => {
    const googleServiceId = '123e4567-e89b-12d3-a456-426614174099';
    const googleService = {
      id: googleServiceId,
      name: 'Gmail',
      type: 'mcp',
      url: 'https://gmailmcp.googleapis.com/mcp/v1',
      health: 'healthy',
      isConnected: true,
      oauthClientId: 'google-client',
      oauthHasToken: true,
    };
    const discoveredTools = [
      {
        name: 'gmail_list',
        description: 'List messages',
        inputSchema: { type: 'object' },
      },
    ];

    function mockGoogleDiscovery(authState: { authState: string; reason?: string }) {
      mockDbManager.getService.mockResolvedValue(googleService);
      mockMCPClientManager.discoverTools.mockResolvedValue(discoveredTools);
      mockOAuthManager.getOAuthAuthState = vi
        .fn()
        .mockResolvedValue(authState);
    }

    it('marks unhealthy and broadcasts when discovery succeeds but auth needs reconnect', async () => {
      mockGoogleDiscovery({ authState: 'needs_reconnect', reason: 'no_refresh_token' });
      const broadcast = vi.fn();
      serviceManager.setStatusBroadcaster(broadcast);

      const result = await serviceManager.discoverServiceTools(googleServiceId);

      // The tools are real (Google served them); only the health changes.
      expect(result).toEqual([
        {
          name: 'gmail_list',
          description: 'List messages',
          inputSchema: { type: 'object' },
          enabled: true,
        },
      ]);
      expect(mockDbManager.updateServiceStatus).toHaveBeenCalledWith(
        googleServiceId,
        false,
        'unhealthy',
      );
      expect(broadcast).toHaveBeenCalledWith({
        serviceId: googleServiceId,
        health: 'unhealthy',
        isConnected: false,
        lastPing: expect.any(String),
      });
    });

    it('reports unhealthy from checkServiceHealth when auth needs reconnect', async () => {
      mockGoogleDiscovery({ authState: 'needs_reconnect', reason: 'refresh_rejected' });
      const broadcast = vi.fn();
      serviceManager.setStatusBroadcaster(broadcast);

      const result = await serviceManager.checkServiceHealth(googleServiceId);

      expect(result).toEqual({
        success: true,
        health: 'unhealthy',
        isConnected: false,
      });
      expect(mockDbManager.updateServiceStatus).toHaveBeenCalledWith(
        googleServiceId,
        false,
        'unhealthy',
      );
      expect(broadcast).toHaveBeenCalledWith({
        serviceId: googleServiceId,
        health: 'unhealthy',
        isConnected: false,
        lastPing: expect.any(String),
      });
    });

    it('updates the DB status even when no broadcaster is wired', async () => {
      mockGoogleDiscovery({ authState: 'needs_reconnect', reason: 'no_refresh_token' });

      const result = await serviceManager.discoverServiceTools(googleServiceId);

      expect(Array.isArray(result)).toBe(true);
      expect(mockDbManager.updateServiceStatus).toHaveBeenCalledWith(
        googleServiceId,
        false,
        'unhealthy',
      );
    });

    it('stays healthy for a Google card whose auth is ok', async () => {
      mockGoogleDiscovery({ authState: 'ok' });
      const broadcast = vi.fn();
      serviceManager.setStatusBroadcaster(broadcast);

      const result = await serviceManager.discoverServiceTools(googleServiceId);

      expect(Array.isArray(result)).toBe(true);
      expect(mockDbManager.updateServiceStatus).toHaveBeenCalledWith(
        googleServiceId,
        true,
        'healthy',
      );
      expect(broadcast).not.toHaveBeenCalled();
    });

    it('ignores auth state for non-Google cards', async () => {
      const linearService = {
        id: '123e4567-e89b-12d3-a456-426614174098',
        name: 'Linear',
        type: 'mcp',
        url: 'https://mcp.linear.app/mcp',
        oauthClientId: 'linear-client',
        oauthHasToken: true,
      };
      mockDbManager.getService.mockResolvedValue(linearService);
      mockMCPClientManager.discoverTools.mockResolvedValue(discoveredTools);
      mockOAuthManager.getOAuthAuthState = vi.fn().mockResolvedValue({
        authState: 'needs_reconnect',
        reason: 'refresh_rejected',
      });
      const broadcast = vi.fn();
      serviceManager.setStatusBroadcaster(broadcast);

      const result = await serviceManager.discoverServiceTools(linearService.id);

      expect(Array.isArray(result)).toBe(true);
      expect(mockDbManager.updateServiceStatus).toHaveBeenCalledWith(
        linearService.id,
        true,
        'healthy',
      );
      expect(broadcast).not.toHaveBeenCalled();
      expect(mockOAuthManager.getOAuthAuthState).not.toHaveBeenCalled();
    });

    it('stays unhealthy against a stub Google MCP server that serves tools/list without auth', async () => {
      // This file mocks `./mcp-client-manager`; reach past the mock for the
      // real client so the MCP protocol behavior is genuinely exercised.
      const { MCPClientManager: RealMCPClientManager } =
        await vi.importActual<typeof import('./mcp-client-manager')>(
          './mcp-client-manager',
        );
      const seen: Array<{ method: string; auth: string | null }> = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_input: unknown, init?: { method?: string; headers?: unknown; body?: unknown }) => {
          const method = init?.method ?? 'GET';
          if (method === 'GET') {
            return new Response('no sse', { status: 405 });
          }
          if (method === 'DELETE') {
            return new Response(null, { status: 200 });
          }
          const msg = JSON.parse(String(init?.body ?? '{}'));
          const auth = new Headers(init?.headers as HeadersInit).get('authorization');
          seen.push({ method: msg.method, auth });
          if (msg.method === 'initialize') {
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  protocolVersion: '2025-03-26',
                  capabilities: { tools: {} },
                  serverInfo: { name: 'stub-google', version: '1.0.0' },
                },
              }),
              {
                status: 200,
                headers: {
                  'content-type': 'application/json',
                  'mcp-session-id': 'stub-session',
                },
              },
            );
          }
          if (msg.method === 'notifications/initialized') {
            return new Response(null, { status: 202 });
          }
          if (msg.method === 'tools/list') {
            // Google behavior: discovery succeeds with no Authorization header.
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  tools: [
                    {
                      name: 'gmail_list',
                      description: 'List messages',
                      inputSchema: { type: 'object' },
                    },
                  ],
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          if (msg.method === 'tools/call') {
            // ...while only tools/call enforces auth.
            return new Response(JSON.stringify({ error: 'invalid_token' }), {
              status: 401,
              headers: {
                'content-type': 'application/json',
                'www-authenticate': 'Bearer resource_metadata="https://example"',
              },
            });
          }
          return new Response('not found', { status: 404 });
        }),
      );
      try {
        const realMcp = new RealMCPClientManager(
          async () => null, // No usable access token (expired, no refresh token).
          async () => null, // Nothing to refresh with.
        );
        try {
          const statusUpdates: Array<{ isConnected: boolean; health: string }> = [];
          const dbFake = {
            getService: vi.fn().mockResolvedValue(googleService),
            updateServiceStatus: vi
              .fn()
              .mockImplementation(async (_id: string, isConnected: boolean, health: string) => {
                statusUpdates.push({ isConnected, health });
              }),
          };
          const oauthFake = {
            getOAuthAuthState: vi.fn().mockResolvedValue({
              authState: 'needs_reconnect',
              reason: 'no_refresh_token',
            }),
          };
          const manager = new ServiceManager(
            dbFake as unknown as DatabaseManager,
            realMcp,
            oauthFake as unknown as OAuthManager,
            {} as unknown as import('../vault/oauth-client-secret-vault').OAuthClientSecretVault,
          );
          const broadcast = vi.fn();
          manager.setStatusBroadcaster(broadcast);

          const tools = await manager.discoverServiceTools(googleServiceId);

          expect(seen).toContainEqual({ method: 'tools/list', auth: null });
          expect(tools).toEqual([
            {
              name: 'gmail_list',
              description: 'List messages',
              inputSchema: { type: 'object' },
              enabled: true,
            },
          ]);
          expect(statusUpdates).toEqual([{ isConnected: false, health: 'unhealthy' }]);
          expect(broadcast).toHaveBeenCalledWith({
            serviceId: googleServiceId,
            health: 'unhealthy',
            isConnected: false,
            lastPing: expect.any(String),
          });

          const health = await manager.checkServiceHealth(googleServiceId);
          expect(health).toEqual({
            success: true,
            health: 'unhealthy',
            isConnected: false,
          });

          const call = await manager.callServiceTool({
            serviceId: googleServiceId,
            toolName: 'gmail_list',
            arguments: {},
          });
          expect(call.success).toBe(false);
          expect(call).toMatchObject({ error_code: 'MCP_AUTH_ERROR' });
        } finally {
          await realMcp.cleanup();
        }
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });
});
