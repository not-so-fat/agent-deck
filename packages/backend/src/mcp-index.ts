import { AgentDeckMCPServer } from './mcp-server';
import { ensureAdminSecret } from './trusted-session/admin-secret';
import { installFatalHandlers, logFatalAndExit, logProcessStart } from './lib/fatal';
import { installGracefulShutdown } from './lib/graceful-shutdown';

installFatalHandlers('mcp');

async function startMCPServer() {
  const port = process.env.AGENT_DECK_MCP_PORT
    ? Number.parseInt(process.env.AGENT_DECK_MCP_PORT, 10)
    : 3001;
  const host = process.env.AGENT_DECK_MCP_HOST ?? '127.0.0.1';
  const backendUrl = process.env.AGENT_DECK_BACKEND_URL ?? 'http://127.0.0.1:8000';

  logProcessStart('mcp', { host, port, backendUrl });

  try {
    console.log('🚀 Starting Agent Deck MCP Server...');

    // NOT-1393: the separate per-run worker listener (port 2211,
    // runner-grant bearers only) is retired. The MCP process serves the
    // single owner loopback surface only — normal local sessions bind
    // by deck header (name or UUID), folder pin, or default deck, and
    // standing agent grants authenticate on the same surface. No
    // worker env config can open another listener.
    // NOT-1439: the MCP process ensures the admin secret at startup
    // (the backend ensures the same file), so bearer-free initializes
    // always have a proof to verify against.
    await ensureAdminSecret();
    const mcpServer = new AgentDeckMCPServer(port, backendUrl, undefined, host);
    await mcpServer.start();

    console.log('✅ Agent Deck MCP Server is ready to accept connections');

    installGracefulShutdown({ label: 'mcp', close: () => mcpServer.stop() });
  } catch (error) {
    // logFatalAndExit writes the message, the cause and a hint, synchronously.
    logFatalAndExit('mcp', `startup failed before listening on ${host}:${port}`, error);
  }
}

startMCPServer();
