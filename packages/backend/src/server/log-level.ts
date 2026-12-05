import type { FastifyServerOptions } from 'fastify';

const LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

export type BackendLogLevel = (typeof LEVELS)[number];

function isBackendLogLevel(value: string): value is BackendLogLevel {
  return (LEVELS as readonly string[]).includes(value);
}

/**
 * Default Fastify request logging is warn so routine /health and live-display
 * traffic does not flood journald. Operators can set AGENT_DECK_LOG_LEVEL or
 * LOG_LEVEL to raise verbosity for debugging.
 */
export function resolveBackendLogLevel(env: NodeJS.ProcessEnv = process.env): BackendLogLevel {
  const override = env.AGENT_DECK_LOG_LEVEL?.trim() || env.LOG_LEVEL?.trim();
  if (override) {
    const normalized = override.toLowerCase();
    if (isBackendLogLevel(normalized)) {
      return normalized;
    }
  }
  return 'warn';
}

export function buildFastifyLoggerOptions(
  env: NodeJS.ProcessEnv = process.env,
): NonNullable<FastifyServerOptions['logger']> {
  return { level: resolveBackendLogLevel(env) };
}