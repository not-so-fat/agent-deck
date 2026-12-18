/**
 * NOT-1192: owner-listed extra MCP servers loader — valid fixture parses,
 * malformed JSON / bad tool lists / non-stdio entries fail closed to no
 * extras, and readonly vs edit tool sets resolve per profile.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  WORKER_EXTRA_MCP_SERVERS_FILE_ENV,
  extraMcpAllowedTools,
  extraMcpAttachNotice,
  extraMcpClaudeEntries,
  extraMcpCursorEntries,
  isExtraMcpToolAllowed,
  loadWorkerExtraMcpServers,
  parseWorkerExtraMcpServers,
} from './worker-extra-mcp-servers';

const VALID_FIXTURE = JSON.stringify({
  servers: {
    echomem: {
      command: 'echomem-mcp',
      args: ['serve', '--stdio'],
      env: { ECHOMEM_HOME: '/srv/echomem' },
      tools: {
        readonly: ['search_memories'],
        edit: ['search_memories', 'save_conversation'],
      },
    },
    probe: {
      command: 'probe-mcp',
      tools: { readonly: ['allowed_ro'], edit: ['allowed_ro', 'allowed_edit'] },
    },
  },
});

describe('worker extra MCP servers loader (NOT-1192)', () => {
  it('parses a valid fixture: stdio entries, env, and per-profile tools', () => {
    const load = parseWorkerExtraMcpServers(VALID_FIXTURE);
    expect(load.warnings).toEqual([]);
    expect(load.names).toEqual(['echomem', 'probe']);
    const echomem = load.servers.find((server) => server.name === 'echomem');
    expect(echomem).toEqual({
      name: 'echomem',
      command: 'echomem-mcp',
      args: ['serve', '--stdio'],
      env: { ECHOMEM_HOME: '/srv/echomem' },
      tools: { readonly: ['search_memories'], edit: ['search_memories', 'save_conversation'] },
    });
    const probe = load.servers.find((server) => server.name === 'probe');
    expect(probe?.args).toEqual([]);
    expect(probe?.env).toBeUndefined();
  });

  it('accepts dotted MCP tool names (memory.search) and resolves them per profile', () => {
    const load = parseWorkerExtraMcpServers(
      JSON.stringify({
        servers: {
          probe: {
            command: 'probe-mcp',
            tools: {
              readonly: ['memory.search'],
              edit: ['memory.search', 'memory.save_conversation', 'deep.memory.search.v2'],
            },
          },
        },
      }),
    );
    expect(load.warnings).toEqual([]);
    expect(load.names).toEqual(['probe']);
    expect(isExtraMcpToolAllowed(load, 'readonly', 'probe', 'memory.search')).toBe(true);
    expect(isExtraMcpToolAllowed(load, 'readonly', 'probe', 'memory.save_conversation')).toBe(false);
    expect(isExtraMcpToolAllowed(load, 'edit', 'probe', 'memory.save_conversation')).toBe(true);
    expect(isExtraMcpToolAllowed(load, 'edit', 'probe', 'deep.memory.search.v2')).toBe(true);
    expect(isExtraMcpToolAllowed(load, 'readonly', 'probe', 'deep.memory.search.v2')).toBe(false);
  });

  it('resolves readonly vs edit tool sets correctly', () => {
    const load = parseWorkerExtraMcpServers(VALID_FIXTURE);
    expect([...extraMcpAllowedTools(load, 'readonly', 'echomem')]).toEqual(['search_memories']);
    expect([...extraMcpAllowedTools(load, 'edit', 'echomem')]).toEqual([
      'search_memories',
      'save_conversation',
    ]);
    expect(isExtraMcpToolAllowed(load, 'readonly', 'echomem', 'search_memories')).toBe(true);
    expect(isExtraMcpToolAllowed(load, 'readonly', 'echomem', 'save_conversation')).toBe(false);
    expect(isExtraMcpToolAllowed(load, 'edit', 'echomem', 'save_conversation')).toBe(true);
    expect(isExtraMcpToolAllowed(load, 'edit', 'probe', 'allowed_ro')).toBe(true);
    expect(isExtraMcpToolAllowed(load, 'edit', 'probe', 'forbidden')).toBe(false);
    expect(isExtraMcpToolAllowed(load, 'readonly', 'unlisted', 'search_memories')).toBe(false);
  });

  it('builds stdio entries for Claude (typed) and Cursor/Muse (plain)', () => {
    const load = parseWorkerExtraMcpServers(VALID_FIXTURE);
    expect(extraMcpClaudeEntries(load).echomem).toEqual({
      type: 'stdio',
      command: 'echomem-mcp',
      args: ['serve', '--stdio'],
      env: { ECHOMEM_HOME: '/srv/echomem' },
    });
    expect(extraMcpCursorEntries(load).probe).toEqual({ command: 'probe-mcp', args: [] });
    expect(extraMcpAttachNotice(load)).toBe('Worker extra MCP servers attached: echomem, probe');
    expect(extraMcpAttachNotice(parseWorkerExtraMcpServers('{"servers":{}}'))).toBeNull();
  });

  it('fails closed (no extras) on malformed JSON', () => {
    const load = parseWorkerExtraMcpServers('{not json');
    expect(load.servers).toEqual([]);
    expect(load.names).toEqual([]);
    expect(load.warnings).toHaveLength(1);
    expect(load.warnings[0]).toContain('agent-deck only');
  });

  it('warnings never copy owner-file values into the run log (sentinel secrets)', () => {
    const SENTINEL = 'sentinel secret value 9f3a!';
    // Short token for the malformed-JSON cases: JSON.parse diagnostics quote
    // only the first ~10 chars of input, so a long sentinel would not leak
    // verbatim there (the type-value cases below quote it in full).
    const SHORT_SENTINEL = 'supersecret';
    const cases: string[] = [
      // Malformed JSON: JSON.parse diagnostics on this runtime quote the input.
      SHORT_SENTINEL,
      SENTINEL,
      `{"servers":{"probe":{"command":"${SENTINEL}"`,
      // Non-stdio type value, string and nested-object forms.
      JSON.stringify({
        servers: { probe: { type: SENTINEL, command: 'probe-mcp', tools: { readonly: [], edit: [] } } },
      }),
      JSON.stringify({
        servers: {
          probe: { type: { nested: SENTINEL }, command: 'probe-mcp', tools: { readonly: [], edit: [] } },
        },
      }),
      // Command / args / env values sitting next to a later failure (bad tools).
      JSON.stringify({
        servers: {
          probe: {
            command: SENTINEL,
            args: [SENTINEL],
            env: { TOKEN: SENTINEL },
            tools: { readonly: ['*'], edit: [] },
          },
        },
      }),
      // Invalid tool name value.
      JSON.stringify({
        servers: { probe: { command: 'probe-mcp', tools: { readonly: [SENTINEL], edit: [] } } },
      }),
      // Unsupported entry key, tools profile key, and top-level key.
      JSON.stringify({
        servers: { probe: { command: 'probe-mcp', [SENTINEL]: true, tools: { readonly: [], edit: [] } } },
      }),
      JSON.stringify({
        servers: {
          probe: { command: 'probe-mcp', tools: { readonly: [], edit: [], [SENTINEL]: [] } },
        },
      }),
      JSON.stringify({ servers: {}, [SENTINEL]: true }),
      // Invalid server name: an arbitrary string, never a validated name.
      JSON.stringify({
        servers: { [`bad ${SENTINEL} name`]: { command: 'probe-mcp', tools: { readonly: [], edit: [] } } },
      }),
    ];
    for (const text of cases) {
      const load = parseWorkerExtraMcpServers(text);
      expect(load.servers).toEqual([]);
      expect(load.names).toEqual([]);
      expect(load.warnings).toHaveLength(1);
      expect(load.warnings[0]).not.toContain(SENTINEL);
      expect(load.warnings[0]).not.toContain(SHORT_SENTINEL);
      expect(load.warnings[0]).toContain('agent-deck only');
    }
    // The malformed-JSON reason is fully generic: no parser diagnostic, no input.
    expect(parseWorkerExtraMcpServers(SHORT_SENTINEL).warnings[0]).toBe(
      'Worker extra MCP servers file is invalid (malformed JSON); continuing with agent-deck only.',
    );
  });

  it('load warnings name the owner file path but never its contents', () => {
    const SENTINEL = 'supersecret';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-extra-mcp-'));
    try {
      const filePath = path.join(dir, 'worker-mcp.json');
      fs.writeFileSync(filePath, SENTINEL, 'utf8');
      const load = loadWorkerExtraMcpServers({ [WORKER_EXTRA_MCP_SERVERS_FILE_ENV]: filePath });
      expect(load.servers).toEqual([]);
      expect(load.warnings).toHaveLength(1);
      expect(load.warnings[0]).toContain(filePath);
      expect(load.warnings[0]).not.toContain(SENTINEL);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed on non-stdio entries (http type, url key, missing command)', () => {
    for (const text of [
      JSON.stringify({ servers: { probe: { type: 'http', url: 'http://127.0.0.1:9/mcp', tools: { readonly: [], edit: [] } } } }),
      JSON.stringify({ servers: { probe: { url: 'http://127.0.0.1:9/mcp', tools: { readonly: [], edit: [] } } } }),
      JSON.stringify({ servers: { probe: { args: [], tools: { readonly: [], edit: [] } } } }),
      JSON.stringify({ servers: { probe: { type: 'sse', command: 'x', tools: { readonly: [], edit: [] } } } }),
    ]) {
      const load = parseWorkerExtraMcpServers(text);
      expect(load.servers).toEqual([]);
      expect(load.warnings).toHaveLength(1);
    }
  });

  it('fails closed on bad tool lists (non-array, non-string, wildcard, missing profile)', () => {
    for (const tools of [
      { readonly: 'search_memories', edit: [] },
      { readonly: [42], edit: [] },
      { readonly: ['*'], edit: [] },
      { readonly: ['memory.*'], edit: [] },
      { readonly: ['memory..search'], edit: [] },
      { readonly: ['.memory'], edit: [] },
      { readonly: ['memory.'], edit: [] },
      { readonly: ['a__b'], edit: [] },
      { readonly: ['mcp__probe__x'], edit: [] },
      { readonly: ['mcp__probe__memory.search'], edit: [] },
      { readonly: [''] , edit: [] },
      { readonly: [] },
      { readonly: [], edit: [], broad: [] },
      'search_memories',
    ]) {
      const load = parseWorkerExtraMcpServers(
        JSON.stringify({ servers: { probe: { command: 'probe-mcp', tools } } }),
      );
      expect(load.servers).toEqual([]);
      expect(load.warnings).toHaveLength(1);
    }
  });

  it('fails closed on structural problems (top level, servers map, reserved name, bad args/env)', () => {
    for (const text of [
      '[]',
      JSON.stringify({}),
      JSON.stringify({ servers: [] }),
      JSON.stringify({ servers: {}, extra: true }),
      JSON.stringify({
        servers: { 'agent-deck': { command: 'probe-mcp', tools: { readonly: [], edit: [] } } },
      }),
      JSON.stringify({
        servers: { probe: { command: 'probe-mcp', args: 'serve', tools: { readonly: [], edit: [] } } },
      }),
      JSON.stringify({
        servers: { probe: { command: 'probe-mcp', env: { TOKEN: 42 }, tools: { readonly: [], edit: [] } } },
      }),
      JSON.stringify({
        servers: { 'bad name': { command: 'probe-mcp', tools: { readonly: [], edit: [] } } },
      }),
    ]) {
      const load = parseWorkerExtraMcpServers(text);
      expect(load.servers).toEqual([]);
      expect(load.warnings).toHaveLength(1);
    }
  });

  it('one invalid server rejects the whole file (no partial widening)', () => {
    const load = parseWorkerExtraMcpServers(
      JSON.stringify({
        servers: {
          probe: { command: 'probe-mcp', tools: { readonly: ['allowed_ro'], edit: [] } },
          broken: { type: 'http', url: 'http://127.0.0.1:9/mcp', tools: { readonly: [], edit: [] } },
        },
      }),
    );
    expect(load.servers).toEqual([]);
    expect(load.names).toEqual([]);
  });

  it('an explicit stdio type is accepted', () => {
    const load = parseWorkerExtraMcpServers(
      JSON.stringify({
        servers: {
          probe: { type: 'stdio', command: 'probe-mcp', tools: { readonly: [], edit: [] } },
        },
      }),
    );
    expect(load.names).toEqual(['probe']);
    expect(load.warnings).toEqual([]);
  });

  it('loads from the env-named file; unset or missing path is silent agent-deck-only', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-extra-mcp-'));
    try {
      const filePath = path.join(dir, 'worker-mcp.json');
      fs.writeFileSync(filePath, VALID_FIXTURE, 'utf8');

      const loaded = loadWorkerExtraMcpServers({ [WORKER_EXTRA_MCP_SERVERS_FILE_ENV]: filePath });
      expect(loaded.names).toEqual(['echomem', 'probe']);
      expect(loaded.warnings).toEqual([]);

      const unset = loadWorkerExtraMcpServers({});
      expect(unset).toEqual({ servers: [], names: [], warnings: [] });

      const missing = loadWorkerExtraMcpServers({
        [WORKER_EXTRA_MCP_SERVERS_FILE_ENV]: path.join(dir, 'absent.json'),
      });
      expect(missing).toEqual({ servers: [], names: [], warnings: [] });

      fs.writeFileSync(filePath, '{broken', 'utf8');
      const invalid = loadWorkerExtraMcpServers({ [WORKER_EXTRA_MCP_SERVERS_FILE_ENV]: filePath });
      expect(invalid.servers).toEqual([]);
      expect(invalid.warnings[0]).toContain(filePath);
      expect(invalid.warnings[0]).toContain('agent-deck only');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('unreadable owner file (injected EACCES) is exact silent empty load like missing', () => {
    const unreadable = loadWorkerExtraMcpServers(
      { [WORKER_EXTRA_MCP_SERVERS_FILE_ENV]: '/nonexistent-owner/worker-mcp.json' },
      () => ({ error: 'EACCES: permission denied' }),
    );
    expect(unreadable).toEqual({ servers: [], names: [], warnings: [] });
    // And identical to the missing-path outcome.
    const missing = loadWorkerExtraMcpServers(
      { [WORKER_EXTRA_MCP_SERVERS_FILE_ENV]: '/nonexistent-owner/worker-mcp.json' },
      () => ({ missing: true }),
    );
    expect(unreadable).toEqual(missing);
    expect(extraMcpAttachNotice(unreadable)).toBeNull();
  });
});
