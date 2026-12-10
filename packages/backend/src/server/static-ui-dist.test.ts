import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { resolveStaticUiDist } from './index';

describe('resolveStaticUiDist isolation (NOT-801 D1)', () => {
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
    expect(() => resolveStaticUiDist({ AGENT_DECK_UI_DIST: outside })).toThrow(
      /outside test-owned storage/,
    );
    expect(fs.existsSync(outside)).toBe(false);
  });

  it('resolves a tmpdir override when it exists, undefined otherwise', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-static-ui-'));
    try {
      expect(resolveStaticUiDist({ AGENT_DECK_UI_DIST: dir })).toBe(path.resolve(dir));
      expect(
        resolveStaticUiDist({ AGENT_DECK_UI_DIST: path.join(dir, 'missing-ui-dist') }),
      ).toBeUndefined();
      expect(resolveStaticUiDist({})).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
