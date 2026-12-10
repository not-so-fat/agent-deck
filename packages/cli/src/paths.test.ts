import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { resolveUiDist } from './paths';

describe('resolveUiDist isolation (NOT-801 D1)', () => {
  const ENV = 'AGENT_DECK_UI_DIST';
  const previous = process.env[ENV];

  afterEach(() => {
    if (previous === undefined) {
      delete process.env[ENV];
    } else {
      process.env[ENV] = previous;
    }
  });

  it('rejects an override outside test-owned storage before any I/O', () => {
    const outside = path.join(path.sep, 'agent-deck-canary-outside-tmpdir');
    process.env[ENV] = outside;
    expect(() => resolveUiDist()).toThrow(/outside test-owned storage/);
    expect(fs.existsSync(outside)).toBe(false);
  });

  it('honors a tmpdir override when it exists, undefined when it does not', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-ui-dist-'));
    try {
      process.env[ENV] = dir;
      expect(resolveUiDist()).toBe(path.resolve(dir));
      process.env[ENV] = path.join(dir, 'missing-ui-dist');
      expect(resolveUiDist()).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
