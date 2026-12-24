import { describe, expect, it, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  MUSE_SCHEMA_VERSION,
  buildAgentDeckEntry,
  buildCodexAgentDeckEntry,
  buildGlobalFallbackHttpEntry,
  codexTomlHasLauncherEntry,
  formatCodexGlobalFallbackSection,
  formatCodexMcpSection,
  isHttpAgentDeckEntry,
  isLegacyBareHttpAgentDeckEntry,
  isLegacyClaudeLaunchEntry,
  isLegacyMuseLaunchEntry,
  isMcpLaunchEntry,
  mergeCodexTomlConfig,
  mergeMcpServerConfig,
  mergeMuseServerConfig,
  prepareUserOnlyConfigFile,
  readHttpWorkspaceHeader,
  resolveConfigPath,
  spliceManagedJsonEntry,
  windowsAclProvesOwnerOnly,
  writeJsonFile,
} from './mcp-config';
import { compareSemver } from './upgrade';

describe('mergeMcpServerConfig', () => {
  it('adds agent-deck without removing other servers', () => {
    const merged = mergeMcpServerConfig(
      {
        mcpServers: {
          memory: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'] },
        },
      },
      { command: 'agent-deck', args: ['mcp-launch'] },
    );

    expect(merged.mcpServers).toEqual({
      memory: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'] },
      'agent-deck': { command: 'agent-deck', args: ['mcp-launch'] },
    });
  });
});

describe('buildAgentDeckEntry', () => {
  it('NOT-565: uses the headerless HTTP fallback for claude without a workspace root', () => {
    // toEqual fails on any extra field: no headers, no launcher keys.
    expect(buildAgentDeckEntry('claude', { host: '127.0.0.2', mcpPort: 3001 })).toEqual({
      type: 'http',
      url: 'http://127.0.0.2:3001/mcp',
    });
    expect(buildGlobalFallbackHttpEntry({ host: '127.0.0.2', mcpPort: 3001 })).toEqual({
      type: 'http',
      url: 'http://127.0.0.2:3001/mcp',
    });
  });

  it('NOT-565: formats the headerless Codex global fallback section', () => {
    expect(formatCodexGlobalFallbackSection({ host: '127.0.0.1', mcpPort: 1110 })).toBe(
      '[mcp_servers.agent-deck]\nurl = "http://127.0.0.1:1110/mcp"',
    );
  });

  it('uses agent-deck launcher for claude-desktop', () => {
    expect(buildAgentDeckEntry('claude-desktop', { host: '127.0.0.1', mcpPort: 3001 })).toEqual({
      command: 'agent-deck',
      args: ['mcp-launch'],
    });
  });

  it('NOT-567: uses the headerless HTTP fallback for cursor without a workspace root', () => {
    // toEqual fails on any extra field: no headers, no type, no launcher keys.
    expect(buildAgentDeckEntry('cursor', { host: '127.0.0.1', mcpPort: 3001 })).toEqual({
      url: 'http://127.0.0.1:3001/mcp',
    });
  });

  it('NOT-563: writes a pure-HTTP entry for claude project folders', () => {
    // toEqual fails on any extra field: no deck id, no launcher keys.
    expect(
      buildAgentDeckEntry(
        'claude',
        { host: '127.0.0.1', mcpPort: 1110 },
        { workspaceRoot: '/tmp/ws' },
      ),
    ).toEqual({
      type: 'http',
      url: 'http://127.0.0.1:1110/mcp',
      headers: { 'x-agent-deck-workspace': '/tmp/ws' },
    });
  });

  it('NOT-563: writes a URL-plus-header entry for codex project folders', () => {
    const expected = {
      url: 'http://127.0.0.1:1110/mcp',
      http_headers: { 'x-agent-deck-workspace': '/tmp/ws' },
    };
    expect(
      buildCodexAgentDeckEntry({ host: '127.0.0.1', mcpPort: 1110 }, { workspaceRoot: '/tmp/ws' }),
    ).toEqual(expected);
    expect(
      buildAgentDeckEntry(
        'codex',
        { host: '127.0.0.1', mcpPort: 1110 },
        { workspaceRoot: '/tmp/ws' },
      ),
    ).toEqual(expected);
  });

  it('NOT-563: codex requires a workspace root for the header', () => {
    expect(() => buildAgentDeckEntry('codex', { host: '127.0.0.1', mcpPort: 1110 })).toThrow(
      /workspaceRoot/,
    );
  });

  it('NOT-567: writes a pure-HTTP entry for cursor project folders', () => {
    // toEqual fails on any extra field: no deck id, no launcher keys.
    expect(
      buildAgentDeckEntry(
        'cursor',
        { host: '127.0.0.1', mcpPort: 1110 },
        { workspaceRoot: '/tmp/ws' },
      ),
    ).toEqual({
      url: 'http://127.0.0.1:1110/mcp',
      headers: { 'x-agent-deck-workspace': '/tmp/ws' },
    });
  });

  it('NOT-567: resolves a relative cursor workspace root to an absolute header', () => {
    // Cursor sends header values literally, so the absolute path is written out.
    expect(
      buildAgentDeckEntry(
        'cursor',
        { host: '127.0.0.1', mcpPort: 1110 },
        { workspaceRoot: 'relative/ws' },
      ),
    ).toEqual({
      url: 'http://127.0.0.1:1110/mcp',
      headers: { 'x-agent-deck-workspace': path.resolve('relative/ws') },
    });
  });

  it('NOT-571: writes the Claude-shaped per-folder HTTP entry for muse', () => {
    // toEqual fails on any extra field: no deck id, no launcher keys.
    // Same object as the Claude branch — the shared .mcp.json collision ends.
    expect(
      buildAgentDeckEntry(
        'muse',
        { host: '127.0.0.1', mcpPort: 1110 },
        { workspaceRoot: '/tmp/ws' },
      ),
    ).toEqual({
      type: 'http',
      url: 'http://127.0.0.1:1110/mcp',
      headers: { 'x-agent-deck-workspace': '/tmp/ws' },
    });
    expect(
      buildAgentDeckEntry(
        'muse',
        { host: '127.0.0.1', mcpPort: 1110 },
        { workspaceRoot: '/tmp/ws' },
      ),
    ).toEqual(
      buildAgentDeckEntry(
        'claude',
        { host: '127.0.0.1', mcpPort: 1110 },
        { workspaceRoot: '/tmp/ws' },
      ),
    );
  });

  it('NOT-571: resolves a relative muse workspace root to an absolute header', () => {
    expect(
      buildAgentDeckEntry(
        'muse',
        { host: '127.0.0.1', mcpPort: 1110 },
        { workspaceRoot: 'relative/ws' },
      ),
    ).toEqual({
      type: 'http',
      url: 'http://127.0.0.1:1110/mcp',
      headers: { 'x-agent-deck-workspace': path.resolve('relative/ws') },
    });
  });

  it('NOT-571: uses the headerless HTTP fallback for muse without a workspace root', () => {
    // toEqual fails on any extra field: no headers, no launcher keys.
    expect(buildAgentDeckEntry('muse', { host: '127.0.0.2', mcpPort: 3001 })).toEqual({
      type: 'http',
      url: 'http://127.0.0.2:3001/mcp',
    });
  });

  it('NOT-572: no Muse entry builder writes the launcher — only HTTP forms remain', () => {
    // Both Muse forms are HTTP: the per-folder entry with a workspace
    // root, the headerless fallback without one. Nothing builds the
    // retired NOT-387 launcher shape; legacy entries are only detected
    // (isLegacyMuseLaunchEntry) and converted by the upgrade path.
    for (const entry of [
      buildAgentDeckEntry('muse', { host: '127.0.0.1', mcpPort: 1110 }),
      buildAgentDeckEntry(
        'muse',
        { host: '127.0.0.1', mcpPort: 1110 },
        { workspaceRoot: '/tmp/ws' },
      ),
    ]) {
      expect(isMcpLaunchEntry(entry)).toBe(false);
      expect(isHttpAgentDeckEntry(entry)).toBe(true);
      expect(entry).not.toHaveProperty('command');
    }
  });

  it('every launcher client entry uses the mcp-launch launcher (claude-desktop/global)', () => {
    expect(
      isMcpLaunchEntry(buildAgentDeckEntry('claude-desktop', { host: '127.0.0.1', mcpPort: 1110 })),
    ).toBe(true);
  });

  it.each(['cursor', 'claude', 'muse'] as const)(
    'NOT-567/NOT-571: pure-MCP client %s never uses the launcher',
    (client) => {
      expect(isMcpLaunchEntry(buildAgentDeckEntry(client, { host: '127.0.0.1', mcpPort: 1110 }))).toBe(
        false,
      );
      expect(
        isHttpAgentDeckEntry(
          buildAgentDeckEntry(
            client,
            { host: '127.0.0.1', mcpPort: 1110 },
            { workspaceRoot: '/tmp/ws' },
          ),
        ),
      ).toBe(true);
    },
  );
});

describe('NOT-563 codex config paths', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('resolves codex project scope to .codex/config.toml and global to ~/.codex/config.toml', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-codex-home-'));
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-codex-workspace-'));
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    try {
      expect(resolveConfigPath('codex', 'project', workspace)).toBe(
        path.join(workspace, '.codex', 'config.toml'),
      );
      expect(resolveConfigPath('codex', 'global')).toBe(
        path.join(home, '.codex', 'config.toml'),
      );
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe('NOT-563 codex TOML section', () => {
  const entry = buildCodexAgentDeckEntry(
    { host: '127.0.0.1', mcpPort: 1110 },
    { workspaceRoot: '/tmp/ws' },
  );
  const section = [
    '[mcp_servers.agent-deck]',
    'url = "http://127.0.0.1:1110/mcp"',
    'http_headers = { "x-agent-deck-workspace" = "/tmp/ws" }',
  ].join('\n');

  it('formats the canonical section from the entry', () => {
    expect(formatCodexMcpSection(entry)).toBe(section);
  });

  it('escapes backslashes and quotes in values', () => {
    expect(
      formatCodexMcpSection({
        url: 'http://127.0.0.1:1110/mcp',
        http_headers: { 'x-agent-deck-workspace': 'C:\\ws\\"quoted"' },
      }),
    ).toBe(
      [
        '[mcp_servers.agent-deck]',
        'url = "http://127.0.0.1:1110/mcp"',
        'http_headers = { "x-agent-deck-workspace" = "C:\\\\ws\\\\\\"quoted\\"" }',
      ].join('\n'),
    );
  });

  it('writes the section alone for a missing file', () => {
    expect(mergeCodexTomlConfig('', section)).toBe(`${section}\n`);
  });

  it('appends after unrelated content with a blank separator, preserving every byte', () => {
    const existing = '[model]\nname = "gpt-5"\n\n[mcp_servers.other]\nurl = "http://example.com/mcp"\n';
    expect(mergeCodexTomlConfig(existing, section)).toBe(`${existing}\n${section}\n`);
  });

  it('appends after a file with no trailing newline', () => {
    expect(mergeCodexTomlConfig('[model]\nname = "gpt-5"', section)).toBe(
      `[model]\nname = "gpt-5"\n\n${section}\n`,
    );
  });

  it('replaces a stale agent-deck section in place, keeping the blank separator', () => {
    const existing = [
      '[model]',
      'name = "gpt-5"',
      '',
      '[mcp_servers.agent-deck]',
      'url = "http://127.0.0.1:9999/mcp"',
      '',
      '[mcp_servers.other]',
      'url = "http://example.com/mcp"',
      '',
    ].join('\n');
    const merged = mergeCodexTomlConfig(existing, section);
    expect(merged).toBe(
      [
        '[model]',
        'name = "gpt-5"',
        '',
        section,
        '',
        '[mcp_servers.other]',
        'url = "http://example.com/mcp"',
        '',
      ].join('\n'),
    );
    expect(merged).not.toContain('9999');
    expect(mergeCodexTomlConfig(merged, section)).toBe(merged);
  });

  it('removes a stale env sub-table adjoining the parent section', () => {
    // The layout `codex mcp add --env` writes: a stale launcher parent plus
    // an env sub-table that must not survive next to the pure-HTTP entry.
    const existing = [
      '[mcp_servers.agent-deck]',
      'command = "agent-deck"',
      '',
      '[mcp_servers.agent-deck.env]',
      'AGENT_DECK_WORKSPACE = "/stale/ws"',
      '',
      '[mcp_servers.other]',
      'url = "http://example.com/mcp"',
      '',
    ].join('\n');
    const merged = mergeCodexTomlConfig(existing, section);
    expect(merged).toBe(
      [section, '', '[mcp_servers.other]', 'url = "http://example.com/mcp"', ''].join('\n'),
    );
    expect(merged).not.toContain('AGENT_DECK_WORKSPACE');
    expect(merged).not.toContain('command = ');
    expect(mergeCodexTomlConfig(merged, section)).toBe(merged);
  });

  it('removes a non-adjacent sub-table elsewhere in the file', () => {
    const existing = [
      '[mcp_servers.agent-deck]',
      'url = "http://127.0.0.1:9999/mcp"',
      '',
      '[mcp_servers.other]',
      'url = "http://example.com/mcp"',
      '',
      '[mcp_servers.agent-deck.env]',
      'FOO = "bar"',
      '',
      '[model]',
      'name = "gpt-5"',
      '',
    ].join('\n');
    const merged = mergeCodexTomlConfig(existing, section);
    expect(merged).toBe(
      [
        section,
        '',
        '[mcp_servers.other]',
        'url = "http://example.com/mcp"',
        '',
        '[model]',
        'name = "gpt-5"',
        '',
      ].join('\n'),
    );
    expect(merged).not.toContain('FOO');
    expect(mergeCodexTomlConfig(merged, section)).toBe(merged);
  });

  it('removes an http_headers sub-table that would redefine the inline headers', () => {
    const merged = mergeCodexTomlConfig(
      [
        '[mcp_servers.agent-deck]',
        'url = "http://127.0.0.1:9999/mcp"',
        '[mcp_servers.agent-deck.http_headers]',
        'x-agent-deck-workspace = "/stale/ws"',
        '',
      ].join('\n'),
      section,
    );
    expect(merged).toBe(`${section}\n`);
    expect(merged).not.toContain('/stale/ws');
  });

  it('removes quoted and whitespace-padded sub-table headers', () => {
    const merged = mergeCodexTomlConfig(
      '[mcp_servers."agent-deck"]\nurl = "http://127.0.0.1:9999/mcp"\n\n[mcp_servers."agent-deck".env]\nFOO = "bar"\n',
      section,
    );
    expect(merged).toBe(`${section}\n`);
    const padded = mergeCodexTomlConfig(
      '[ mcp_servers . agent-deck ]\nurl = "http://127.0.0.1:9999/mcp"\n',
      section,
    );
    expect(padded).toBe(`${section}\n`);
  });

  it('leaves a merely prefixed sibling section alone', () => {
    const existing = '[mcp_servers.agent-deck-env]\nurl = "http://example.com/mcp"\n';
    expect(mergeCodexTomlConfig(existing, section)).toBe(`${existing}\n${section}\n`);
  });

  it('replaces a single-line inline table under [mcp_servers]', () => {
    const existing = [
      '[mcp_servers]',
      'agent-deck = { url = "http://127.0.0.1:9999/mcp" }',
      'other = { url = "http://example.com/mcp" }',
      '',
    ].join('\n');
    const merged = mergeCodexTomlConfig(existing, section);
    expect(merged).toBe(
      ['[mcp_servers]', 'other = { url = "http://example.com/mcp" }', '', section, ''].join('\n'),
    );
    expect(merged).not.toContain('9999');
    expect(mergeCodexTomlConfig(merged, section)).toBe(merged);
  });

  it('replaces dotted keys under [mcp_servers]', () => {
    const existing = [
      '[mcp_servers]',
      'other = { url = "http://example.com/mcp" }',
      'agent-deck.url = "http://127.0.0.1:9999/mcp"',
      'agent-deck.token = "stale"',
      '',
    ].join('\n');
    const merged = mergeCodexTomlConfig(existing, section);
    expect(merged).toBe(
      ['[mcp_servers]', 'other = { url = "http://example.com/mcp" }', '', section, ''].join('\n'),
    );
    expect(merged).not.toContain('9999');
    expect(merged).not.toContain('stale');
    expect(mergeCodexTomlConfig(merged, section)).toBe(merged);
  });

  it('replaces a multi-line inline table under [mcp_servers]', () => {
    const existing = [
      '[mcp_servers]',
      'agent-deck = {',
      '  url = "http://127.0.0.1:9999/mcp", # a { brace in a comment',
      '  note = "a } brace { in a string",',
      '}',
      '',
      '[model]',
      'name = "gpt-5"',
      '',
    ].join('\n');
    const merged = mergeCodexTomlConfig(existing, section);
    expect(merged).toBe(
      ['[mcp_servers]', '[model]', 'name = "gpt-5"', '', section, ''].join('\n'),
    );
    expect(merged).not.toContain('9999');
    expect(mergeCodexTomlConfig(merged, section)).toBe(merged);
  });

  it('ignores a nested agent-deck key inside another server table', () => {
    const existing = ['[mcp_servers]', 'other = {', '  agent-deck = "nested",', '}', ''].join(
      '\n',
    );
    const merged = mergeCodexTomlConfig(existing, section);
    expect(merged).toBe(`${existing}\n${section}\n`);
    expect(merged).toContain('agent-deck = "nested"');
    expect(mergeCodexTomlConfig(merged, section)).toBe(merged);
  });

  it('normalizes a quoted section header', () => {
    const merged = mergeCodexTomlConfig(
      '[mcp_servers."agent-deck"]\nurl = "http://127.0.0.1:9999/mcp"\n',
      section,
    );
    expect(merged).toBe(`${section}\n`);
  });

  it('is idempotent', () => {
    const cases = [
      '',
      '[model]\nname = "gpt-5"\n',
      '[mcp_servers."agent-deck"]\nurl = "http://127.0.0.1:9999/mcp"\n',
      '[mcp_servers.agent-deck]\nurl = "http://127.0.0.1:9999/mcp"\n\n[mcp_servers.agent-deck.env]\nFOO = "bar"\n',
      '[mcp_servers]\nagent-deck = { url = "http://127.0.0.1:9999/mcp" }\n',
      '[mcp_servers]\nagent-deck.url = "http://127.0.0.1:9999/mcp"\n',
      `${section}\n`,
    ];
    for (const existing of cases) {
      const once = mergeCodexTomlConfig(existing, section);
      expect(mergeCodexTomlConfig(once, section)).toBe(once);
    }
  });
});

describe('NOT-387 resolveConfigPath', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('resolves muse global settings through XDG_CONFIG_HOME when set', () => {
    const xdg = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-muse-xdg-'));
    const previousXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = xdg;
    try {
      expect(resolveConfigPath('muse', 'global')).toBe(path.join(xdg, 'muse', 'settings.json'));
    } finally {
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousXdg;
      fs.rmSync(xdg, { recursive: true, force: true });
    }
  });

  it.each([{ xdg: undefined }, { xdg: '' }, { xdg: '   ' }])(
    'falls back to ~/.config/muse when XDG_CONFIG_HOME is %j',
    ({ xdg }) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-muse-home-'));
      const previousXdg = process.env.XDG_CONFIG_HOME;
      vi.spyOn(os, 'homedir').mockReturnValue(home);
      if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = xdg;
      try {
        expect(resolveConfigPath('muse', 'global')).toBe(
          path.join(home, '.config', 'muse', 'settings.json'),
        );
      } finally {
        if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = previousXdg;
        fs.rmSync(home, { recursive: true, force: true });
      }
    },
  );

  it('resolves muse project scope to root .mcp.json', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-muse-home-'));
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-muse-workspace-'));
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    try {
      expect(resolveConfigPath('muse', 'project', workspace)).toBe(
        path.join(workspace, '.mcp.json'),
      );
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('keeps every existing client config path unchanged', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-mcp-home-'));
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-mcp-workspace-'));
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    try {
      expect(resolveConfigPath('cursor', 'global')).toBe(path.join(home, '.cursor', 'mcp.json'));
      expect(resolveConfigPath('cursor', 'project', workspace)).toBe(
        path.join(workspace, '.cursor', 'mcp.json'),
      );
      expect(resolveConfigPath('claude', 'global')).toBe(path.join(home, '.claude.json'));
      expect(resolveConfigPath('claude', 'project', workspace)).toBe(
        path.join(workspace, '.mcp.json'),
      );
      expect(resolveConfigPath('claude-desktop', 'global')).toContain('claude_desktop_config.json');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe('NOT-387 mergeMuseServerConfig', () => {
  const configPath = path.join('/tmp', 'xdg', 'muse', 'settings.json');
  // NOT-572: setup only merges HTTP entries now — the launcher shape is
  // never written, only detected as legacy and replaced.
  const entry = {
    type: 'http',
    url: 'http://127.0.0.1:1110/mcp',
  };

  it('sets schema_version when absent', () => {
    expect(mergeMuseServerConfig({}, entry, configPath)).toEqual({
      schema_version: MUSE_SCHEMA_VERSION,
      mcpServers: { 'agent-deck': entry },
    });
    expect(MUSE_SCHEMA_VERSION).toBe(1);
  });

  it('preserves every unrelated root key and MCP server', () => {
    const existing = {
      theme: 'dark',
      schema_version: 1,
      mcpServers: {
        memory: { command: 'npx', args: ['-y', 'memory'] },
        'agent-deck': { command: 'agent-deck', args: ['mcp-launch'], env: { STALE: 'yes' } },
      },
    };
    const merged = mergeMuseServerConfig(existing, entry, configPath);
    expect(merged).toEqual({
      theme: 'dark',
      schema_version: 1,
      mcpServers: { memory: { command: 'npx', args: ['-y', 'memory'] }, 'agent-deck': entry },
    });
    // The merge never mutates its input.
    expect(existing.mcpServers['agent-deck']).toEqual({
      command: 'agent-deck',
      args: ['mcp-launch'],
      env: { STALE: 'yes' },
    });
  });

  it.each([{ version: 2 }, { version: '1' }, { version: null }])(
    'rejects incompatible schema_version %j with path and expected version',
    ({ version }) => {
      expect(() => mergeMuseServerConfig({ schema_version: version }, entry, configPath)).toThrow(
        expect.objectContaining({
          message: expect.stringContaining(configPath),
        }),
      );
      expect(() => mergeMuseServerConfig({ schema_version: version }, entry, configPath)).toThrow(
        /expected 1/,
      );
    },
  );
});

describe('NOT-570 muse global HTTP fallback', () => {
  const ENDPOINT = { host: '127.0.0.1', mcpPort: 1110 };
  const configPath = path.join('/tmp', 'xdg', 'muse', 'settings.json');

  it('writes the headerless { type: http, url } entry Muse reports as streamable-http', () => {
    // toEqual fails on any extra field: no headers, no launcher keys.
    expect(buildGlobalFallbackHttpEntry(ENDPOINT)).toEqual({
      type: 'http',
      url: 'http://127.0.0.1:1110/mcp',
    });
    expect(isHttpAgentDeckEntry(buildGlobalFallbackHttpEntry(ENDPOINT))).toBe(true);
    expect(isMcpLaunchEntry(buildGlobalFallbackHttpEntry(ENDPOINT))).toBe(false);
  });

  it('replaces a legacy launcher entry outright — no leftover stdio fields', () => {
    const merged = mergeMuseServerConfig(
      {
        theme: 'dark',
        schema_version: 1,
        mcpServers: {
          memory: { command: 'npx', args: ['-y', 'memory'] },
          'agent-deck': {
            command: 'agent-deck',
            args: ['mcp-launch'],
            env: { AGENT_DECK_MCP_PORT: '9999', AGENT_DECK_HOST: '127.0.0.1' },
          },
        },
      },
      buildGlobalFallbackHttpEntry(ENDPOINT),
      configPath,
    );
    const servers = merged.mcpServers as Record<string, unknown>;
    // Exact fallback fields only — toEqual fails on any leftover field.
    expect(servers['agent-deck']).toEqual({ type: 'http', url: 'http://127.0.0.1:1110/mcp' });
    expect(servers['agent-deck']).not.toHaveProperty('command');
    expect(servers['agent-deck']).not.toHaveProperty('args');
    expect(servers['agent-deck']).not.toHaveProperty('env');
    // Unrelated settings, servers, and schema_version survive.
    expect(merged.theme).toBe('dark');
    expect(merged.schema_version).toBe(1);
    expect(servers.memory).toEqual({ command: 'npx', args: ['-y', 'memory'] });
  });

  it('merge is idempotent: a second merge is deep-equal', () => {
    const once = mergeMuseServerConfig({}, buildGlobalFallbackHttpEntry(ENDPOINT), configPath);
    expect(mergeMuseServerConfig(once, buildGlobalFallbackHttpEntry(ENDPOINT), configPath)).toEqual(
      once,
    );
  });
});

describe('legacy bare HTTP detection', () => {
  it('flags url-only entries', () => {
    expect(isLegacyBareHttpAgentDeckEntry({ url: 'http://127.0.0.1:1110/mcp' })).toBe(true);
    expect(isMcpLaunchEntry({ url: 'http://127.0.0.1:1110/mcp' })).toBe(false);
  });

  it('recognizes mcp-launch entries', () => {
    expect(isMcpLaunchEntry({ command: 'agent-deck', args: ['mcp-launch'] })).toBe(true);
    expect(
      isMcpLaunchEntry({ command: '/opt/homebrew/bin/agent-deck', args: ['mcp-launch'] }),
    ).toBe(true);
    expect(
      isMcpLaunchEntry({ command: 'C:\\tools\\agent-deck.cmd', args: ['mcp-launch'] }),
    ).toBe(true);
    expect(isMcpLaunchEntry({ command: 'agent-deck', args: ['other', 'mcp-launch'] })).toBe(false);
    expect(isLegacyBareHttpAgentDeckEntry({ command: 'agent-deck', args: ['mcp-launch'] })).toBe(false);
  });

  it('NOT-567: detects HTTP entries with or without the workspace header', () => {
    expect(isHttpAgentDeckEntry({ url: 'http://127.0.0.1:1110/mcp' })).toBe(true);
    expect(
      isHttpAgentDeckEntry({
        url: 'http://127.0.0.1:1110/mcp',
        headers: { 'x-agent-deck-workspace': '/tmp/ws' },
      }),
    ).toBe(true);
    expect(isHttpAgentDeckEntry({ command: 'agent-deck', args: ['mcp-launch'] })).toBe(false);
    expect(isHttpAgentDeckEntry({})).toBe(false);
    expect(isHttpAgentDeckEntry(undefined)).toBe(false);
  });

  it('NOT-567: reads the workspace header only from HTTP entries', () => {
    expect(
      readHttpWorkspaceHeader({
        url: 'http://127.0.0.1:1110/mcp',
        headers: { 'x-agent-deck-workspace': '/tmp/ws' },
      }),
    ).toBe('/tmp/ws');
    // Headerless fallback and non-HTTP entries carry no header.
    expect(readHttpWorkspaceHeader({ url: 'http://127.0.0.1:1110/mcp' })).toBeUndefined();
    expect(
      readHttpWorkspaceHeader({
        command: 'agent-deck',
        args: ['mcp-launch'],
        env: { AGENT_DECK_WORKSPACE: '/tmp/ws' },
      }),
    ).toBeUndefined();
    expect(readHttpWorkspaceHeader({})).toBeUndefined();
  });
});

describe('NOT-566 isLegacyClaudeLaunchEntry', () => {
  it('matches legacy Claude launcher entries by the stdio type or the workspace pin', () => {
    // Global shape: stdio type, no workspace pin.
    expect(
      isLegacyClaudeLaunchEntry({
        type: 'stdio',
        command: 'agent-deck',
        args: ['mcp-launch'],
        env: { AGENT_DECK_MCP_PORT: '1110', AGENT_DECK_HOST: '127.0.0.1' },
      }),
    ).toBe(true);
    // Project shape without the type: the workspace pin alone marks it.
    expect(
      isLegacyClaudeLaunchEntry({
        command: 'agent-deck',
        args: ['mcp-launch'],
        env: {
          AGENT_DECK_MCP_PORT: '1110',
          AGENT_DECK_HOST: '127.0.0.1',
          AGENT_DECK_WORKSPACE: '/tmp/ws',
        },
      }),
    ).toBe(true);
  });

  it('never matches the Muse-shaped launcher entry', () => {
    // The retired NOT-387 Muse shape (command/args/env only) carries
    // neither Claude marker and must stay out of the Claude rewrite —
    // it matches isLegacyMuseLaunchEntry instead (NOT-572).
    const museEntry = {
      command: 'agent-deck',
      args: ['mcp-launch'],
      env: { AGENT_DECK_MCP_PORT: '1110', AGENT_DECK_HOST: '127.0.0.1' },
    };
    expect(isMcpLaunchEntry(museEntry)).toBe(true);
    expect(isLegacyClaudeLaunchEntry(museEntry)).toBe(false);
    expect(isLegacyMuseLaunchEntry(museEntry)).toBe(true);
  });

  it('rejects non-launcher entries and empty workspace pins', () => {
    expect(isLegacyClaudeLaunchEntry({ type: 'http', url: 'http://127.0.0.1:1110/mcp' })).toBe(
      false,
    );
    expect(isLegacyClaudeLaunchEntry({ command: 'agent-deck', args: ['mcp-launch'] })).toBe(false);
    expect(
      isLegacyClaudeLaunchEntry({
        command: 'agent-deck',
        args: ['mcp-launch'],
        env: { AGENT_DECK_WORKSPACE: '' },
      }),
    ).toBe(false);
  });
});

describe('NOT-572 isLegacyMuseLaunchEntry', () => {
  const MUSE_ENTRY = {
    command: 'agent-deck',
    args: ['mcp-launch'],
    env: { AGENT_DECK_MCP_PORT: '1110', AGENT_DECK_HOST: '127.0.0.1' },
  };

  it('matches the retired Muse launcher shape (no type, no workspace pin)', () => {
    expect(isMcpLaunchEntry(MUSE_ENTRY)).toBe(true);
    expect(isLegacyMuseLaunchEntry(MUSE_ENTRY)).toBe(true);
    // A bare launcher with no env at all is still Muse-shaped: neither
    // Claude marker is present.
    expect(
      isLegacyMuseLaunchEntry({ command: 'agent-deck', args: ['mcp-launch'] }),
    ).toBe(true);
  });

  it('never matches Claude-marked launcher entries', () => {
    expect(
      isLegacyMuseLaunchEntry({
        type: 'stdio',
        command: 'agent-deck',
        args: ['mcp-launch'],
        env: { AGENT_DECK_MCP_PORT: '1110', AGENT_DECK_HOST: '127.0.0.1' },
      }),
    ).toBe(false);
    expect(
      isLegacyMuseLaunchEntry({
        command: 'agent-deck',
        args: ['mcp-launch'],
        env: {
          AGENT_DECK_MCP_PORT: '1110',
          AGENT_DECK_HOST: '127.0.0.1',
          AGENT_DECK_WORKSPACE: '/tmp/ws',
        },
      }),
    ).toBe(false);
  });

  it('rejects HTTP entries and custom wrappers', () => {
    expect(
      isLegacyMuseLaunchEntry({ type: 'http', url: 'http://127.0.0.1:1110/mcp' }),
    ).toBe(false);
    expect(
      isLegacyMuseLaunchEntry({ command: 'npx', args: ['-y', 'custom-wrapper'] }),
    ).toBe(false);
    expect(isLegacyMuseLaunchEntry(undefined)).toBe(false);
  });
});

describe('compareSemver', () => {
  it('detects newer patch versions', () => {
    expect(compareSemver('1.1.1', '1.1.0')).toBeGreaterThan(0);
    expect(compareSemver('1.1.0', '1.1.1')).toBeLessThan(0);
    expect(compareSemver('1.1.0', '1.1.0')).toBe(0);
  });
});

describe('NOT-566 codexTomlHasLauncherEntry', () => {
  it('matches a managed launcher section', () => {
    expect(
      codexTomlHasLauncherEntry(
        '[mcp_servers.agent-deck]\ncommand = "agent-deck"\nargs = ["mcp-launch"]\n',
      ),
    ).toBe(true);
  });

  it('matches a quoted managed header with trailing content', () => {
    expect(
      codexTomlHasLauncherEntry(
        '[model]\nname = "gpt-5"\n\n[mcp_servers."agent-deck"]  # legacy\ncommand = "agent-deck"\nargs = ["mcp-launch"]\n\n[mcp_servers.other]\nurl = "http://example.com/mcp"\n',
      ),
    ).toBe(true);
  });

  it('matches a dotted launcher definition under bare [mcp_servers]', () => {
    expect(
      codexTomlHasLauncherEntry(
        '[mcp_servers]\nagent-deck = {command="agent-deck", args=["mcp-launch"]}\n',
      ),
    ).toBe(true);
  });

  it('matches a multi-line inline launcher definition', () => {
    expect(
      codexTomlHasLauncherEntry(
        '[mcp_servers]\nagent-deck = {\n  command="agent-deck",\n  args=["mcp-launch"],\n}\n',
      ),
    ).toBe(true);
  });

  it('ignores pure-HTTP sections', () => {
    expect(
      codexTomlHasLauncherEntry(
        '[mcp_servers.agent-deck]\nurl = "http://127.0.0.1:1110/mcp"\nhttp_headers = { "x-agent-deck-workspace" = "/tmp/ws" }\n',
      ),
    ).toBe(false);
  });

  it('ignores other servers that mention mcp-launch', () => {
    expect(
      codexTomlHasLauncherEntry(
        '[mcp_servers.other]\ncommand = "agent-deck"\nargs = ["mcp-launch"]\n',
      ),
    ).toBe(false);
    // A nested agent-deck key inside another server's table is not ours.
    expect(
      codexTomlHasLauncherEntry(
        '[mcp_servers]\nother = {command="agent-deck", args=["mcp-launch"]}\n',
      ),
    ).toBe(false);
  });

  it('ignores prefixed siblings and empty text', () => {
    expect(
      codexTomlHasLauncherEntry(
        '[mcp_servers.agent-deck-env]\ncommand = "agent-deck"\nargs = ["mcp-launch"]\n',
      ),
    ).toBe(false);
    expect(codexTomlHasLauncherEntry('')).toBe(false);
  });
});

describe('NOT-1427 repair: byte-preserving managed JSON splice', () => {
  const entry = { type: 'http', url: 'http://127.0.0.1:1110/mcp', headers: { 'x-agent-deck-standing-admin': 's'.repeat(40) } };

  it('replaces only the agent-deck value; compact unrelated bytes survive exactly', () => {
    const original =
      '{"theme":"dark","mcpServers":{"memory":{"command":"npx","args":["-y","caf\\u00e9"]},"agent-deck":{"url":"http://127.0.0.1:1110/mcp"}}}\n';
    const next = mergeMcpServerConfig(JSON.parse(original) as Record<string, unknown>, entry);
    const spliced = spliceManagedJsonEntry(original, next);
    expect(spliced).not.toBeNull();
    expect(spliced!.slice(0, spliced!.indexOf('"agent-deck"'))).toBe(
      original.slice(0, original.indexOf('"agent-deck"')),
    );
    expect(JSON.parse(spliced!)).toEqual(next);
    // Idempotent: splicing the same entry again changes nothing.
    expect(spliceManagedJsonEntry(spliced!, next)).toBe(spliced);
  });

  it('inserts agent-deck into existing servers and schema_version at the root', () => {
    const original = '{\n  "theme": "dark",\n  "mcpServers": {\n    "memory": {"command": "npx"}\n  }\n}\n';
    const next = {
      theme: 'dark',
      schema_version: 1,
      mcpServers: { memory: { command: 'npx' }, 'agent-deck': entry },
    };
    const spliced = spliceManagedJsonEntry(original, next);
    expect(spliced).not.toBeNull();
    expect(JSON.parse(spliced!)).toEqual(next);
    expect(spliced).toContain('"memory": {"command": "npx"}');
    expect(spliceManagedJsonEntry(spliced!, next)).toBe(spliced);
  });

  it('inserts mcpServers into a root without one', () => {
    const original = '{"theme":"dark"}\n';
    const next = { theme: 'dark', mcpServers: { 'agent-deck': entry } };
    const spliced = spliceManagedJsonEntry(original, next);
    expect(JSON.parse(spliced!)).toEqual(next);
    expect(spliced!.startsWith('{"theme":"dark"')).toBe(true);
  });

  it('removes only the agent-deck entry', () => {
    const original =
      '{"mcpServers":{"memory":{"command":"npx"},"agent-deck":{"url":"http://127.0.0.1:1110/mcp"}}}\n';
    const next = { mcpServers: { memory: { command: 'npx' } } };
    const spliced = spliceManagedJsonEntry(original, next);
    expect(JSON.parse(spliced!)).toEqual(next);
    expect(spliced).toContain('{"command":"npx"}');
  });

  it('falls back (null) when anything unmanaged differs', () => {
    const original = '{"theme":"dark","mcpServers":{"agent-deck":{"url":"http://x/mcp"}}}';
    const next = { theme: 'light', mcpServers: { 'agent-deck': entry } };
    expect(spliceManagedJsonEntry(original, next)).toBeNull();
  });

  it('splices a statusLine change (setup installs it in the same file) without reformatting', () => {
    const original =
      '{"mcpServers":{"agent-deck":{"url":"http://127.0.0.1:1110/mcp"}},"other":[1,2,  3]}\n';
    const next = {
      mcpServers: { 'agent-deck': entry },
      other: [1, 2, 3],
      statusLine: { type: 'command', command: '/bin/agent-deck statusline' },
    };
    const spliced = spliceManagedJsonEntry(original, next);
    expect(spliced).not.toBeNull();
    expect(JSON.parse(spliced!)).toEqual(next);
    expect(spliced).toContain('"other":[1,2,  3]');
    expect(spliceManagedJsonEntry(spliced!, next)).toBe(spliced);
  });

  it('writeJsonFile preserves unrelated bytes through the public writer', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-splice-'));
    try {
      const filePath = path.join(dir, 'mcp.json');
      const original =
        '{"mcpServers":{"memory":{"command":"npx","args":["-y","caf\\u00e9"]},"agent-deck":{"url":"http://127.0.0.1:1110/mcp"}}}\n';
      fs.writeFileSync(filePath, original);
      writeJsonFile(filePath, mergeMcpServerConfig(JSON.parse(original), entry));
      const written = fs.readFileSync(filePath, 'utf8');
      expect(written.slice(0, written.indexOf('"agent-deck"'))).toBe(
        original.slice(0, original.indexOf('"agent-deck"')),
      );
      const before = written;
      writeJsonFile(filePath, mergeMcpServerConfig(JSON.parse(written), entry));
      expect(fs.readFileSync(filePath, 'utf8')).toBe(before);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('NOT-1427 repair: Windows literal-secret gate', () => {
  it('refuses a win32 literal write it cannot prove owner-only, naming file and icacls fix, writing nothing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-win32-'));
    try {
      const filePath = path.join(dir, 'settings.json');
      let thrown: unknown;
      try {
        prepareUserOnlyConfigFile(filePath, 0o600, 'win32');
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toContain(filePath);
      expect((thrown as Error).message).toContain('icacls');
      // The gate runs before any secret write: no file was created.
      expect(fs.existsSync(filePath)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'refuses an existing win32 file when icacls cannot tighten it (unavailable on POSIX)',
    () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-win32-'));
      try {
        const filePath = path.join(dir, 'settings.json');
        fs.writeFileSync(filePath, '{}');
        expect(() => prepareUserOnlyConfigFile(filePath, 0o600, 'win32')).toThrow(filePath);
        expect(() => prepareUserOnlyConfigFile(filePath, 0o600, 'win32')).toThrow(/icacls/);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // NOT-1427 repair round 4: owner/broad matching is by ACE principal
  // (the token before `:(`), never a substring scan — the echoed file
  // path line (`C:\Users\alice\...`) contains the username but grants
  // nothing, and a different principal (`alice2`) is not the owner.
  it('does not let the echoed file-path line satisfy the owner check', () => {
    const output = [
      'C:\\Users\\alice\\settings.json',
      '    BUILTIN\\Users:(I)(R)',
      '    NT AUTHORITY\\SYSTEM:(I)(F)',
      '',
      'Successfully processed 1 files; Failed processing 0 files',
    ].join('\r\n');
    expect(windowsAclProvesOwnerOnly(output, 'alice')).toBe(false);
  });

  it('proves owner-only when the owner ACE principal is present and no broad principal is', () => {
    const output = [
      'C:\\Users\\alice\\settings.json',
      '    DESKTOP-1\\alice:(F)',
      '',
      'Successfully processed 1 files; Failed processing 0 files',
    ].join('\r\n');
    expect(windowsAclProvesOwnerOnly(output, 'alice')).toBe(true);
  });

  it('refuses when a broad principal retains an ACE alongside the owner', () => {
    const output = [
      'C:\\Users\\alice\\settings.json',
      '    DESKTOP-1\\alice:(F)',
      '    Everyone:(I)(R)',
      '',
      'Successfully processed 1 files; Failed processing 0 files',
    ].join('\r\n');
    expect(windowsAclProvesOwnerOnly(output, 'alice')).toBe(false);
  });

  it('does not count a merely similar principal (alice2) as the owner (alice)', () => {
    const output = [
      'C:\\Users\\alice\\settings.json',
      '    DESKTOP-1\\alice2:(F)',
      '',
      'Successfully processed 1 files; Failed processing 0 files',
    ].join('\r\n');
    expect(windowsAclProvesOwnerOnly(output, 'alice')).toBe(false);
  });

  // NOT-1427 repair round 5: single-line listings put the file path and
  // the ACE principal on one line (`C:\Users\alice\file OTHER\bob:(F)`).
  // Only the principal token — never the echoed path — may satisfy or
  // defeat the owner check.
  it('single-line listing: the echoed path username does not satisfy the owner check', () => {
    const output = 'C:\\Users\\alice\\settings.json OTHER\\bob:(F)';
    expect(windowsAclProvesOwnerOnly(output, 'alice')).toBe(false);
  });

  it('single-line listing: the owner ACE principal proves owner-only', () => {
    const output = 'C:\\Users\\alice\\settings.json DESKTOP-1\\alice:(F)';
    expect(windowsAclProvesOwnerOnly(output, 'alice')).toBe(true);
  });

  it('single-line listing: a broad principal token defeats the owner check', () => {
    const output = 'C:\\Users\\alice\\settings.json Everyone:(F)';
    expect(windowsAclProvesOwnerOnly(output, 'alice')).toBe(false);
  });

  // A spaced broad principal on a path-prefixed line
  // (`... NT AUTHORITY\Authenticated Users:(F)`) is neither the whole
  // pre-`:(` text nor its last token, so exact candidate matching alone
  // misses it and the owner ACE would wrongly prove owner-only.
  it('single-line listing: a spaced broad principal after the path defeats the owner check', () => {
    const output = [
      'C:\\Users\\alice\\settings.json DESKTOP-1\\alice:(F)',
      'C:\\Users\\alice\\settings.json NT AUTHORITY\\Authenticated Users:(F)',
    ].join('\r\n');
    expect(windowsAclProvesOwnerOnly(output, 'alice')).toBe(false);
  });
});
