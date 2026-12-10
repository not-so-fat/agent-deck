import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  agentDeckHome,
  currentLinkPath,
  localBinDir,
  partialVersionDir,
  versionDir,
  versionsDir,
} from './paths';

describe('managed paths', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-managed-'));
    process.env.AGENT_DECK_HOME = tmp;
  });
  afterEach(() => {
    delete process.env.AGENT_DECK_HOME;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('nests versions under AGENT_DECK_HOME', () => {
    expect(agentDeckHome()).toBe(tmp);
    expect(versionsDir()).toBe(path.join(tmp, 'versions'));
    expect(versionDir('1.2.3')).toBe(path.join(tmp, 'versions', '1.2.3'));
    expect(partialVersionDir('1.2.3', 'tok')).toBe(path.join(tmp, 'versions', '.partial-1.2.3-tok'));
    expect(currentLinkPath()).toBe(path.join(tmp, 'current'));
  });

  it('rejects a local-bin override outside test-owned storage (NOT-801 D1)', () => {
    const previous = process.env.AGENT_DECK_LOCAL_BIN;
    const outside = path.join(path.sep, 'agent-deck-canary-outside-tmpdir');
    process.env.AGENT_DECK_LOCAL_BIN = outside;
    try {
      expect(() => localBinDir()).toThrow(/outside test-owned storage/);
      expect(fs.existsSync(outside)).toBe(false);
    } finally {
      if (previous === undefined) {
        delete process.env.AGENT_DECK_LOCAL_BIN;
      } else {
        process.env.AGENT_DECK_LOCAL_BIN = previous;
      }
    }
  });

  it('honors a tmpdir local-bin override', () => {
    const previous = process.env.AGENT_DECK_LOCAL_BIN;
    const localBin = path.join(tmp, 'local-bin');
    process.env.AGENT_DECK_LOCAL_BIN = localBin;
    try {
      expect(localBinDir()).toBe(path.resolve(localBin));
    } finally {
      if (previous === undefined) {
        delete process.env.AGENT_DECK_LOCAL_BIN;
      } else {
        process.env.AGENT_DECK_LOCAL_BIN = previous;
      }
    }
  });
});
