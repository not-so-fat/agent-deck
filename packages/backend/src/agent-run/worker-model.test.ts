import { describe, expect, it } from 'vitest';

import { validateWorkerModelRequest } from './worker-model';

describe('validateWorkerModelRequest (NOT-767)', () => {
  it('accepts omission on every client', () => {
    for (const client of ['claude', 'codex', 'cursor', 'muse'] as const) {
      expect(validateWorkerModelRequest(client, {})).toEqual({ ok: true });
    }
  });

  it('rejects unsafe syntax before client rules with client-specific messaging', () => {
    const unsafe = validateWorkerModelRequest('claude', { model: 'bad id' });
    expect(unsafe).toMatchObject({ ok: false });
    if (unsafe.ok) throw new Error('expected rejection');
    expect(unsafe.message).toContain('claude');
    expect(unsafe.message).toContain('safe identifier');

    const escape = validateWorkerModelRequest('codex', { model: '../escape' });
    expect(escape).toMatchObject({ ok: false });
    if (escape.ok) throw new Error('expected rejection');
    expect(escape.message).toContain('codex');

    const empty = validateWorkerModelRequest('cursor', { model: '' });
    expect(empty).toMatchObject({ ok: false });
    if (empty.ok) throw new Error('expected rejection');
    expect(empty.message).toContain('cursor');

    const overlong = validateWorkerModelRequest('muse', { model: 'm'.repeat(201) });
    expect(overlong).toMatchObject({ ok: false });
    if (overlong.ok) throw new Error('expected rejection');
    expect(overlong.message).toContain('muse');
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