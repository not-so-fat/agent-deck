import { describe, expect, it } from 'vitest';

import { assertBindHostAllowed, evaluateBindHost, isLoopbackBindHost } from './bind-host';

describe('isLoopbackBindHost', () => {
  it.each(['127.0.0.1', '127.0.0.2', '127.255.255.255', 'localhost', '::1', '[::1]', ' LOCALHOST '])(
    'accepts loopback host %s',
    (host) => {
      expect(isLoopbackBindHost(host)).toBe(true);
    },
  );

  it.each(['0.0.0.0', '::', '[::]', '192.168.1.10', '100.64.0.1', 'example.ts.net', '127.0.0.999', '127.1', ''])(
    'rejects non-loopback host %s',
    (host) => {
      expect(isLoopbackBindHost(host)).toBe(false);
    },
  );
});

describe('evaluateBindHost', () => {
  it('allows the default loopback bind without hosted mode', () => {
    expect(evaluateBindHost('127.0.0.1', {})).toEqual({ allowed: true });
  });

  it('refuses a wildcard bind without hosted mode', () => {
    const decision = evaluateBindHost('0.0.0.0', {});
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) {
      expect(decision.reason).toContain('refusing non-loopback bind host');
      expect(decision.reason).toContain('AGENT_DECK_HOSTED_MODE=1');
    }
  });

  it('refuses a tailnet/LAN bind without hosted mode', () => {
    expect(evaluateBindHost('192.168.1.10', { AGENT_DECK_HOSTED_MODE: '0' }).allowed).toBe(false);
    expect(evaluateBindHost('100.64.0.1', {}).allowed).toBe(false);
  });

  it('allows a non-loopback bind only in hosted mode', () => {
    expect(evaluateBindHost('0.0.0.0', { AGENT_DECK_HOSTED_MODE: '1' })).toEqual({ allowed: true });
  });

  it('assertBindHostAllowed throws before listen for exposed defaults', () => {
    expect(() => assertBindHostAllowed('0.0.0.0', {})).toThrow(/non-loopback/);
    expect(() => assertBindHostAllowed('127.0.0.1', {})).not.toThrow();
  });
});
