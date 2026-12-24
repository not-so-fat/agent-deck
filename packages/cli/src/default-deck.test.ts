import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  approvedWorkerDeckIds,
  readDefaultDeck,
  resolveDefaultDeckPath,
  writeDefaultDeck,
} from '@agent-deck/shared';

import {
  formatDefaultResult,
  parseDefaultArgs,
  runDefault,
  type DefaultDeps,
} from './default-deck';
import {
  formatWorkerDecksResult,
  parseWorkerDecksArgs,
  runWorkerDecks,
  runWorkerDecksCommand,
} from './worker-decks';

const DECKS = [
  { id: '11111111-1111-4111-8111-111111111111', name: 'alpha' },
  { id: '22222222-2222-4222-8222-222222222222', name: 'beta' },
];

const deps: DefaultDeps = {
  resolveDeck: async (ref: string) => {
    const trimmed = ref.trim();
    return (
      DECKS.find((deck) => deck.id === trimmed || deck.name === trimmed) ?? null
    );
  },
};

describe('agent-deck default (NOT-600)', () => {
  let tempHome: string;
  let previousHome: string | undefined;

  beforeEach(() => {
    previousHome = process.env.AGENT_DECK_HOME;
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-default-cli-'));
    process.env.AGENT_DECK_HOME = tempHome;
  });

  afterEach(() => {
    if (previousHome === undefined) {
      delete process.env.AGENT_DECK_HOME;
    } else {
      process.env.AGENT_DECK_HOME = previousHome;
    }
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it('NOT-879: worker-decks approves, shows, and clears worker decks for one calling deck only', async () => {
    const parsed = parseWorkerDecksArgs(['alpha', 'beta']);
    if ('error' in parsed) throw new Error(parsed.error);
    const set = await runWorkerDecks(parsed, { ...deps, homeDir: tempHome });
    if ('error' in set) throw new Error(set.error);
    expect(formatWorkerDecksResult(set)).toBe('Worker decks for alpha set to: beta');
    expect(approvedWorkerDeckIds(tempHome, DECKS[0].id)).toEqual([DECKS[1].id]);
    expect(approvedWorkerDeckIds(tempHome, DECKS[1].id)).toEqual([]);

    expect(await runWorkerDecks({ callerRef: 'alpha', workerRefs: ['alpha'], clear: false }, { ...deps, homeDir: tempHome })).toEqual({
      error: 'A deck cannot be its own worker deck: alpha',
    });
    expect(await runWorkerDecks({ callerRef: 'alpha', workerRefs: ['nope'], clear: false }, { ...deps, homeDir: tempHome })).toEqual({
      error: 'Deck not found: nope',
    });
    expect(approvedWorkerDeckIds(tempHome, DECKS[0].id)).toEqual([DECKS[1].id]);

    const cleared = await runWorkerDecks({ callerRef: 'alpha', workerRefs: [], clear: true }, { ...deps, homeDir: tempHome });
    if ('error' in cleared) throw new Error(cleared.error);
    expect(formatWorkerDecksResult(cleared)).toBe('Worker decks cleared for alpha.');
    expect(approvedWorkerDeckIds(tempHome, DECKS[0].id)).toEqual([]);
  });

  it('NOT-1411: worker-decks --json prints [{id,name}] incl. caller; unknown deck exits nonzero; text unchanged', async () => {
    await runWorkerDecks(
      { callerRef: 'alpha', workerRefs: ['beta'], clear: false },
      { ...deps, homeDir: tempHome },
    );

    expect(parseWorkerDecksArgs(['alpha', '--json'])).toEqual({
      callerRef: 'alpha',
      workerRefs: [],
      clear: false,
      json: true,
    });
    expect(parseWorkerDecksArgs(['alpha'])).toEqual({
      callerRef: 'alpha',
      workerRefs: [],
      clear: false,
      json: false,
    });

    const logged: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });
    const errorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '));
      });
    try {
      const code = await runWorkerDecksCommand(['alpha', '--json'], {
        ...deps,
        homeDir: tempHome,
      });
      expect(code).toBe(0);
      const parsedJson = JSON.parse(logged.join('\n')) as Array<{ id: string; name: string }>;
      expect(parsedJson).toEqual([
        { id: DECKS[0].id, name: 'alpha' },
        { id: DECKS[1].id, name: 'beta' },
      ]);
      for (const deck of parsedJson) {
        expect(deck.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
      }

      logged.length = 0;
      expect(
        await runWorkerDecksCommand(['nope', '--json'], { ...deps, homeDir: tempHome }),
      ).toBe(1);
      expect(logged.join('\n')).toContain('Deck not found: nope');

      logged.length = 0;
      expect(await runWorkerDecksCommand(['alpha'], { ...deps, homeDir: tempHome })).toBe(0);
      expect(logged.join('\n')).toBe('Worker decks for alpha: beta');
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('bare shows none when no default is set', async () => {
    const result = await runDefault({ clear: false }, deps);
    expect(result).toMatchObject({ action: 'show', current: null });
    if ('error' in result) throw new Error('unexpected error');
    expect(formatDefaultResult(result)).toBe('No default deck set.');
  });

  it('sets by name then bare shows id plus name', async () => {
    const set = await runDefault({ deckRef: 'alpha', clear: false }, deps);
    expect(set).toMatchObject({ action: 'set' });
    if ('error' in set) throw new Error('unexpected error');
    expect(set.current).toMatchObject({ deckId: DECKS[0].id, deckName: 'alpha' });
    expect(formatDefaultResult(set)).toBe(
      `Default deck set to alpha (${DECKS[0].id})`,
    );

    const show = await runDefault({ clear: false }, deps);
    if ('error' in show) throw new Error('unexpected error');
    expect(formatDefaultResult(show)).toBe(`Default deck: alpha (${DECKS[0].id})`);
    expect(readDefaultDeck()?.deckId).toBe(DECKS[0].id);
  });

  it('sets by id and overwrites the previous default', async () => {
    await runDefault({ deckRef: 'alpha', clear: false }, deps);
    const set = await runDefault({ deckRef: DECKS[1].id, clear: false }, deps);
    if ('error' in set) throw new Error('unexpected error');
    expect(set.previous?.deckId).toBe(DECKS[0].id);
    expect(set.current).toMatchObject({ deckId: DECKS[1].id, deckName: 'beta' });
  });

  it('rejects an unknown deck without touching the stored default', async () => {
    await runDefault({ deckRef: 'alpha', clear: false }, deps);
    const result = await runDefault({ deckRef: 'nope', clear: false }, deps);
    expect(result).toEqual({ error: 'Deck not found: nope' });
    expect(readDefaultDeck()?.deckId).toBe(DECKS[0].id);
  });

  it('clears the default; clearing again reports nothing to clear', async () => {
    await runDefault({ deckRef: 'alpha', clear: false }, deps);
    const cleared = await runDefault({ clear: true }, deps);
    if ('error' in cleared) throw new Error('unexpected error');
    expect(cleared).toMatchObject({ action: 'clear', cleared: true, current: null });
    expect(formatDefaultResult(cleared)).toBe('Default deck cleared.');
    expect(readDefaultDeck()).toBeNull();

    const again = await runDefault({ clear: true }, deps);
    if ('error' in again) throw new Error('unexpected error');
    expect(again.cleared).toBe(false);
    expect(formatDefaultResult(again)).toBe('No default deck was set.');
  });

  it('bare reports a saved deck that no longer exists, still exit 0 (NOT-606)', async () => {
    await runDefault({ deckRef: 'alpha', clear: false }, deps);
    // The default deck is deleted from the store afterwards: its id no
    // longer resolves, but the default-deck.json record is left in place.
    const withoutAlpha: DefaultDeps = {
      resolveDeck: async (ref: string) => {
        const trimmed = ref.trim();
        return (
          DECKS.filter((deck) => deck.id !== DECKS[0].id).find(
            (deck) => deck.id === trimmed || deck.name === trimmed,
          ) ?? null
        );
      },
    };
    const result = await runDefault({ clear: false }, withoutAlpha);
    // No error: runDefaultCommand prints this to stdout and returns 0.
    if ('error' in result) throw new Error('unexpected error');
    expect(result).toMatchObject({ action: 'show', currentMissing: true });
    expect(formatDefaultResult(result)).toBe(
      'Default deck: alpha (deck no longer exists, run agent-deck default <deck>)',
    );
    // The broken record is reported, never auto-cleared.
    expect(readDefaultDeck()?.deckId).toBe(DECKS[0].id);
  });

  it('bare reports a corrupt default-deck.json with its path, still exit 0 (NOT-606)', async () => {
    const target = resolveDefaultDeckPath();
    fs.writeFileSync(target, '{not json', 'utf8');
    const result = await runDefault({ clear: false }, deps);
    // No error: runDefaultCommand prints this to stdout and returns 0.
    if ('error' in result) throw new Error('unexpected error');
    expect(result).toMatchObject({ action: 'show', current: null, unreadablePath: target });
    const message = formatDefaultResult(result);
    expect(message).toContain('unreadable');
    expect(message).toContain(target);
  });

  it('bare reports an unknown-version default-deck.json as unreadable (NOT-606)', async () => {
    const target = resolveDefaultDeckPath();
    fs.writeFileSync(
      target,
      JSON.stringify({ version: 99, deckId: DECKS[0].id, deckName: 'alpha', updatedAt: 't' }),
      'utf8',
    );
    const result = await runDefault({ clear: false }, deps);
    if ('error' in result) throw new Error('unexpected error');
    expect(formatDefaultResult(result)).toBe(`Default deck file is unreadable: ${target}`);
  });

  it('show keeps resolving a saved deck that still exists (NOT-606)', async () => {
    writeDefaultDeck({ deckId: DECKS[1].id, deckName: 'beta' });
    const result = await runDefault({ clear: false }, deps);
    if ('error' in result) throw new Error('unexpected error');
    expect(result).not.toHaveProperty('currentMissing');
    expect(formatDefaultResult(result)).toBe(`Default deck: beta (${DECKS[1].id})`);
  });

  it('rejects a deck plus --clear and unknown options', () => {
    expect(parseDefaultArgs(['alpha', '--clear'])).toEqual({
      error: 'Pass either a deck or --clear, not both',
    });
    expect(parseDefaultArgs(['--bogus'])).toEqual({
      error: 'Unknown default option: --bogus',
    });
    expect(parseDefaultArgs(['alpha', 'beta'])).toEqual({
      error: 'Unexpected argument: beta',
    });
    expect(parseDefaultArgs(['--clear'])).toEqual({ clear: true, deckRef: undefined });
    expect(parseDefaultArgs([])).toEqual({ clear: false, deckRef: undefined });
  });
});
