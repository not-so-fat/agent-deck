import { describe, expect, it } from 'vitest';

import { buildFastifyLoggerOptions, resolveBackendLogLevel } from './log-level';

describe('resolveBackendLogLevel', () => {
  it('defaults to warn when no override is set', () => {
    expect(resolveBackendLogLevel({})).toBe('warn');
  });

  it('honors AGENT_DECK_LOG_LEVEL before LOG_LEVEL', () => {
    expect(
      resolveBackendLogLevel({ AGENT_DECK_LOG_LEVEL: 'info', LOG_LEVEL: 'debug' }),
    ).toBe('info');
  });

  it('honors LOG_LEVEL when AGENT_DECK_LOG_LEVEL is unset', () => {
    expect(resolveBackendLogLevel({ LOG_LEVEL: 'info' })).toBe('info');
  });

  it('ignores unknown override values and keeps warn default', () => {
    expect(resolveBackendLogLevel({ AGENT_DECK_LOG_LEVEL: 'verbose' })).toBe('warn');
  });

  it('buildFastifyLoggerOptions mirrors the resolved level', () => {
    expect(buildFastifyLoggerOptions({})).toEqual({ level: 'warn' });
    expect(buildFastifyLoggerOptions({ AGENT_DECK_LOG_LEVEL: 'info' })).toEqual({
      level: 'info',
    });
  });
});