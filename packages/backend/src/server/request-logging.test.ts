import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_DECK_AGENT_CLIENT, AGENT_DECK_CLIENT_HEADER } from '@agent-deck/shared';

import { LiveDisplayRegistry } from '../scope/live-display-registry';
import type { TrustedSessionStore } from '../trusted-session/store';
import { registerScopeRoutes } from '../routes/scope';
import { buildFastifyLoggerOptions } from './log-level';

const agentHeaders = { [AGENT_DECK_CLIENT_HEADER]: AGENT_DECK_AGENT_CLIENT };

const liveDisplayBody = {
  mcpSessionId: 'session-log-smoke',
  workspaceRoot: '/repo',
  deckId: '11111111-1111-4111-8111-111111111111',
  deckName: 'Smoke',
  source: 'launch',
  clientName: 'cursor',
  cardCounts: { mcp: 1, credentials: 0, playbooks: 0 },
  updatedAt: new Date().toISOString(),
};

function parseLogLines(chunks: string[]): unknown[] {
  return chunks
    .join('')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as unknown);
}

function isRoutineRequestLog(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const msg = (entry as { msg?: string }).msg;
  return msg === 'incoming request' || msg === 'request completed';
}

describe('default backend request logging', () => {
  const originalEnv = { ...process.env };
  let app: Awaited<ReturnType<typeof buildLoggingProbeApp>> | undefined;
  const logChunks: string[] = [];

  afterEach(async () => {
    await app?.close();
    app = undefined;
    logChunks.length = 0;
    process.env = { ...originalEnv };
  });

  async function buildLoggingProbeApp(env: NodeJS.ProcessEnv) {
    process.env = { ...originalEnv, ...env };
    const probe = Fastify({
      logger: {
        ...buildFastifyLoggerOptions(process.env),
        stream: { write: (chunk: string) => logChunks.push(chunk) },
      },
    });
    probe.get('/health', async () => ({ status: 'ok' }));
    probe.decorate('db', {} as never);
    probe.decorate('liveDisplayRegistry', new LiveDisplayRegistry());
    probe.decorate('trustedSessionStore', {
      getRuntimeSessionModeByMcpSessionId: () => null,
      getRuntimeSessionModesByMcpSessionIds: () => new Map(),
    } as unknown as TrustedSessionStore);
    await probe.register(registerScopeRoutes, { prefix: '/api/scope' });
    await probe.ready();
    return probe;
  }

  it('omits routine /health and live-display touch lines at default warn', async () => {
    delete process.env.AGENT_DECK_LOG_LEVEL;
    delete process.env.LOG_LEVEL;
    app = await buildLoggingProbeApp({});

    await app.inject({ method: 'GET', url: '/health' });
    await app.inject({
      method: 'POST',
      url: '/api/scope/live-display',
      headers: agentHeaders,
      payload: liveDisplayBody,
    });
    await app.inject({
      method: 'POST',
      url: '/api/scope/live-display/session-log-smoke/touch',
      headers: agentHeaders,
    });

    app.log.warn({ smoke: 'NOT-766' }, 'controlled warning for NOT-766');
    app.log.error({ smoke: 'NOT-766' }, 'controlled error for NOT-766');

    const entries = parseLogLines(logChunks);
    expect(entries.some(isRoutineRequestLog)).toBe(false);
    expect(
      entries.some(
        (entry) =>
          entry &&
          typeof entry === 'object' &&
          (entry as { msg?: string }).msg === 'controlled warning for NOT-766',
      ),
    ).toBe(true);
    expect(
      entries.some(
        (entry) =>
          entry &&
          typeof entry === 'object' &&
          (entry as { msg?: string }).msg === 'controlled error for NOT-766',
      ),
    ).toBe(true);
  });

  it('logs routine request lines when AGENT_DECK_LOG_LEVEL is info', async () => {
    app = await buildLoggingProbeApp({ AGENT_DECK_LOG_LEVEL: 'info' });

    await app.inject({ method: 'GET', url: '/health' });

    const entries = parseLogLines(logChunks);
    expect(entries.some(isRoutineRequestLog)).toBe(true);
  });
});