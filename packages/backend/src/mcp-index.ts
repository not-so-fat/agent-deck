import {
  AgentDeckMCPServer,
  MCP_WORKER_HOST_ENV_VAR,
  resolveMcpWorkerListenerConfig,
} from './mcp-server';
import { installFatalHandlers, logFatalAndExit, logProcessStart } from './lib/fatal';
import { installGracefulShutdown } from './lib/graceful-shutdown';

installFatalHandlers('mcp');

async function stopAll(servers: AgentDeckMCPServer[]): Promise<void> {
  const results = await Promise.allSettled(servers.map((server) => server.stop()));
  for (const result of results) {
    if (result.status === 'rejected') {
      throw result.reason;
    }
  }
}

async function startMCPServer() {
  const port = process.env.AGENT_DECK_MCP_PORT
    ? Number.parseInt(process.env.AGENT_DECK_MCP_PORT, 10)
    : 3001;
  const host = process.env.AGENT_DECK_MCP_HOST ?? '127.0.0.1';
  const backendUrl = process.env.AGENT_DECK_BACKEND_URL ?? 'http://127.0.0.1:8000';

  logProcessStart('mcp', { host, port, backendUrl });

  try {
    console.log('🚀 Starting Agent Deck MCP Server...');

    const mcpServer = new AgentDeckMCPServer(port, backendUrl, undefined, host, {
      listenerMode: 'owner',
    });
    await mcpServer.start();
    const servers = [mcpServer];

    console.log('✅ Agent Deck MCP Server is ready to accept connections');

    // NOT-1284: separate run-token-only worker listener, default off.
    // Only an explicit tailnet `AGENT_DECK_MCP_WORKER_HOST` (100.64.0.0/10,
    // fd7a:115c:a1e0::/48, or *.ts.net) enables it; it accepts scoped runner-grant
    // bearers only and never shares the owner loopback trust. A bind
    // failure here is logged loudly and leaves the owner surface
    // serving — the worker surface simply stays absent.
    const workerConfig = resolveMcpWorkerListenerConfig();
    if (workerConfig) {
      try {
        const workerServer = new AgentDeckMCPServer(
          workerConfig.port,
          backendUrl,
          undefined,
          workerConfig.host,
          { listenerMode: 'worker' },
        );
        await workerServer.start();
        servers.push(workerServer);
        console.log(
          `✅ Worker MCP listener (runner-grant only) ready on ${workerConfig.host}:${workerConfig.port}`,
        );
      } catch (error) {
        console.error(
          `❌ Worker MCP listener failed to start on ${workerConfig.host}:${workerConfig.port}; ` +
            'owner loopback continues without it:',
          error,
        );
      }
    } else if (process.env[MCP_WORKER_HOST_ENV_VAR]?.trim()) {
      console.warn(
        `[agent-deck] ${MCP_WORKER_HOST_ENV_VAR} is set but did not resolve to a usable ` +
          'tailnet bind (not 100.64.0.0/10, fd7a:115c:a1e0::/48, or *.ts.net, or invalid port); worker listener remains off.',
      );
    }

    installGracefulShutdown({ label: 'mcp', close: () => stopAll(servers) });
  } catch (error) {
    // logFatalAndExit writes the message, the cause and a hint, synchronously.
    logFatalAndExit('mcp', `startup failed before listening on ${host}:${port}`, error);
  }
}

startMCPServer();
