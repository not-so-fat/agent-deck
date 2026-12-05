import { describe, expect, it } from 'vitest';

import { validateWorkerModelRequest } from './worker-model';

describe('validateWorkerModelRequest (NOT-767)', () => {
  it('accepts omission on every client', () => {
    for (const client of ['claude', 'codex', 'cursor', 'muse'] as const) {
      expect(validateWorkerModelRequest(client, {})).toEqual({ ok: true });
    }
  });

  it('rejects unsafe syntax before client rules', () => {
    expect(validateWorkerModelRequest('claude', { model: 'bad id' })).toMatchObject({ ok: false });
    expect(validateWorkerModelRequest('claude', { model: '../escape' })).toMatchObject({ ok: false });
  });

  it('rejects unsupported claude models with an actionable message', () => {
    const rejected = validateWorkerModelRequest('claude', { model: 'gemini-ultra' });
    expect(rejected).toMatchObject({ ok: false });
    if (rejected.ok) throw new Error('expected rejection');
    expect(rejected.message).toContain('claude');
    expect(rejected.message).toContain('claude-fable-5-2');
  });

  it('accepts claude-fable-5-2', () => {
    expect(validateWorkerModelRequest('claude', { model: 'claude-fable-5-2' })).toEqual({
      ok: true,
      model: 'claude-fable-5-2',
    });
  });

  it('rejects model override on codex/cursor resume', () => {
    for (const client of ['codex', 'cursor'] as const) {
      const rejected = validateWorkerModelRequest(client, {
        model: client === 'codex' ? 'gpt-6.2-sol-high' : 'composer-2.5',
        resumeId: 'thread-1',
      });
      expect(rejected).toMatchObject({ ok: false });
      if (rejected.ok) throw new Error('expected rejection');
      expect(rejected.message).toContain('resume');
    }
  });
});