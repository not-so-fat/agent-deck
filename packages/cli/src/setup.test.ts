import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import {
  buildClaudeCliAddArgs,
  resolveSetupMenubar,
  resolveSetupStatusline,
  runSetup as runSetupCommand,
} from './setup';

import { getAgentDeckVersion } from './version';
import type { CodexRunner } from './codex-plugin';

const noCodex: CodexRunner = async () => ({ code: 127, stdout: '', stderr: '' });
const runSetup = (args: string[], runner = noCodex) => runSetupCommand(args, runner);

const STANDING_ADMIN_HEADER = 'x-agent-deck-standing-admin';

/** Suite admin secret setup/use ensured under $AGENT_DECK_HOME (NOT-1427). */
function suiteAdminSecret(): string {
  const secretPath = path.join(process.env.AGENT_DECK_HOME as string, 'admin-secret');
  try {
    fs.writeFileSync(secretPath, 'not1427-suite-admin-secret-0123456789abcdef\n', { flag: 'wx', mode: 0o600 });
  } catch {
    // another run created it first — read below
  }
  return fs.readFileSync(secretPath, 'utf8').trim();
}


describe('setup statusline defaults', () => {
  it('enables status line for Claude Code by default', () => {
    expect(resolveSetupStatusline('claude')).toBe(true);
  });

  it('enables status line for Cursor CLI by default', () => {
    expect(resolveSetupStatusline('cursor')).toBe(true);
  });

  it('skips status line for Claude Desktop by default', () => {
    expect(resolveSetupStatusline('claude-desktop')).toBe(false);
  });

  it('skips status line for Codex by default', () => {
    expect(resolveSetupStatusline('codex')).toBe(false);
  });

  it('honors --no-statusline', () => {
    expect(resolveSetupStatusline('claude', false)).toBe(false);
  });

  it('honors explicit --statusline for claude-desktop', () => {
    expect(resolveSetupStatusline('claude-desktop', true)).toBe(true);
  });

  it('NOT-565: registers Claude Code global scope with the headerless HTTP fallback', () => {
    const endpoint = { host: '127.0.0.2', mcpPort: 2110 };
    expect(buildClaudeCliAddArgs('global', endpoint)).toEqual([
      'mcp',
      'add',
      '--scope',
      'user',
      '--transport',
      'http',
      'agent-deck',
      'http://127.0.0.2:2110/mcp',
    ]);
  });

  it('NOT-565 repair: Claude Code project scope carries the workspace header', () => {
    const endpoint = { host: '127.0.0.2', mcpPort: 2110 };
    expect(buildClaudeCliAddArgs('project', endpoint, { workspaceRoot: '/tmp/proj' })).toEqual([
      'mcp',
      'add',
      '--scope',
      'project',
      '--transport',
      'http',
      'agent-deck',
      'http://127.0.0.2:2110/mcp',
      '--header',
      'x-agent-deck-workspace: /tmp/proj',
    ]);
  });

  it('enables menubar on macOS by default', () => {
    const expected = process.platform === 'darwin';
    expect(resolveSetupMenubar('cursor')).toBe(expected);
    expect(resolveSetupMenubar('claude')).toBe(expected);
  });

  it('honors --no-menubar', () => {
    expect(resolveSetupMenubar('cursor', false)).toBe(false);
  });

  it('NOT-567: cursor global setup writes the headerless HTTP fallback once, preserving other entries', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-cursor-fallback-'));
    const cursorMcp = path.join(tmpHome, '.cursor', 'mcp.json');
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    fs.mkdirSync(path.dirname(cursorMcp), { recursive: true });
    fs.writeFileSync(
      cursorMcp,
      `${JSON.stringify({ mcpServers: { memory: { command: 'npx', args: ['-y', 'memory'] } } }, null, 2)}\n`,
    );
    const args = [
      '--client',
      'cursor',
      '--scope',
      'global',
      '--host',
      '127.0.0.1',
      '--mcp-port',
      '1110',
      '--no-statusline',
      '--no-menubar',
    ];
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      expect(await runSetup(args)).toBe(0);
      const written = JSON.parse(fs.readFileSync(cursorMcp, 'utf8')) as {
        mcpServers: Record<string, unknown>;
      };
      // Exact fallback fields only — toEqual fails on any extra field.
      expect(written.mcpServers['agent-deck']).toEqual({
        url: 'http://127.0.0.1:1110/mcp',
        headers: { [STANDING_ADMIN_HEADER]: suiteAdminSecret() },
      });
      expect(written.mcpServers.memory).toEqual({ command: 'npx', args: ['-y', 'memory'] });
      expect(fs.readFileSync(cursorMcp, 'utf8')).not.toContain('mcp-launch');
      expect(log.mock.calls.flat().join('\n')).toContain('standing-admin header');

      const beforeSecond = fs.readFileSync(cursorMcp, 'utf8');
      expect(await runSetup(args)).toBe(0);
      expect(fs.readFileSync(cursorMcp, 'utf8')).toBe(beforeSecond);
    } finally {
      log.mockRestore();
      vi.restoreAllMocks();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('NOT-567: cursor global setup upgrades Agent Deck legacy launcher entries', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-cursor-upgrade-'));
    const workspace = path.join(tmpHome, 'workspace');
    const cursorMcp = path.join(tmpHome, '.cursor', 'mcp.json');
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    fs.mkdirSync(path.dirname(cursorMcp), { recursive: true });
    fs.writeFileSync(
      cursorMcp,
      `${JSON.stringify(
        {
          mcpServers: {
            memory: { command: 'npx', args: ['-y', 'memory'] },
            'agent-deck': {
              command: 'agent-deck',
              args: ['mcp-launch'],
              env: {
                AGENT_DECK_HOST: '127.0.0.1',
                AGENT_DECK_MCP_PORT: '9999',
                AGENT_DECK_WORKSPACE: workspace,
              },
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    const args = [
      '--client',
      'cursor',
      '--scope',
      'global',
      '--host',
      '127.0.0.1',
      '--mcp-port',
      '1110',
      '--no-statusline',
      '--no-menubar',
    ];
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      expect(await runSetup(args)).toBe(0);
      const written = JSON.parse(fs.readFileSync(cursorMcp, 'utf8')) as {
        mcpServers: Record<string, unknown>;
      };
      // The workspace pin and stale endpoint are gone — the fallback carries neither.
      expect(written.mcpServers['agent-deck']).toEqual({
        url: 'http://127.0.0.1:1110/mcp',
        headers: { [STANDING_ADMIN_HEADER]: suiteAdminSecret() },
      });
      expect(written.mcpServers.memory).toEqual({ command: 'npx', args: ['-y', 'memory'] });
      expect(fs.readFileSync(cursorMcp, 'utf8')).not.toContain('mcp-launch');
      expect(fs.readFileSync(cursorMcp, 'utf8')).not.toContain('AGENT_DECK_WORKSPACE');
      expect(log.mock.calls.flat().join('\n')).toContain('standing-admin header');
    } finally {
      log.mockRestore();
      vi.restoreAllMocks();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('NOT-567: cursor global setup leaves a custom entry untouched', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-cursor-custom-'));
    const cursorMcp = path.join(tmpHome, '.cursor', 'mcp.json');
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    fs.mkdirSync(path.dirname(cursorMcp), { recursive: true });
    const custom = {
      mcpServers: {
        memory: { command: 'npx', args: ['-y', 'memory'] },
        'agent-deck': { command: 'npx', args: ['-y', 'custom-wrapper'] },
      },
    };
    const original = `${JSON.stringify(custom, null, 2)}\n`;
    fs.writeFileSync(cursorMcp, original);
    const args = [
      '--client',
      'cursor',
      '--scope',
      'global',
      '--host',
      '127.0.0.1',
      '--mcp-port',
      '1110',
      '--no-statusline',
      '--no-menubar',
    ];
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      expect(await runSetup(args)).toBe(0);
      expect(warn.mock.calls.flat().join('\n')).toContain('left custom agent-deck entry unchanged');
      expect(fs.readFileSync(cursorMcp, 'utf8')).toBe(original);
    } finally {
      log.mockRestore();
      warn.mockRestore();
      vi.restoreAllMocks();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('NOT-567: cursor project setup writes the per-folder header entry, preserving other entries', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-cursor-proj-'));
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-cursor-projw-'));
    execFileSync('git', ['init'], { cwd: workspace, stdio: 'ignore' });
    const projectMcp = path.join(workspace, '.cursor', 'mcp.json');
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(workspace);
    fs.mkdirSync(path.dirname(projectMcp), { recursive: true });
    fs.writeFileSync(
      projectMcp,
      `${JSON.stringify(
        {
          mcpServers: {
            memory: { command: 'npx', args: ['-y', 'memory'] },
            'agent-deck': {
              command: 'agent-deck',
              args: ['mcp-launch'],
              env: {
                AGENT_DECK_HOST: '127.0.0.1',
                AGENT_DECK_MCP_PORT: '9999',
                AGENT_DECK_WORKSPACE: '/stale/ws',
              },
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    const args = [
      '--client',
      'cursor',
      '--scope',
      'project',
      '--host',
      '127.0.0.1',
      '--mcp-port',
      '1110',
      '--no-statusline',
      '--no-menubar',
    ];
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      expect(await runSetup(args)).toBe(0);
      const written = JSON.parse(fs.readFileSync(projectMcp, 'utf8')) as {
        mcpServers: Record<string, unknown>;
      };
      // Same NOT-567 shape `agent-deck use` writes — workspace header kept,
      // so the folder does not fall into the unassigned session.
      expect(written.mcpServers['agent-deck']).toEqual({
        url: 'http://127.0.0.1:1110/mcp',
        headers: { 'x-agent-deck-workspace': workspace, [STANDING_ADMIN_HEADER]: suiteAdminSecret() },
      });
      expect(written.mcpServers.memory).toEqual({ command: 'npx', args: ['-y', 'memory'] });

      const beforeSecond = fs.readFileSync(projectMcp, 'utf8');
      expect(await runSetup(args)).toBe(0);
      expect(fs.readFileSync(projectMcp, 'utf8')).toBe(beforeSecond);
    } finally {
      cwd.mockRestore();
      log.mockRestore();
      vi.restoreAllMocks();
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('NOT-296: Codex setup installs no status-line hook even with explicit --statusline', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-codex-nostatus-'));
    const codexDir = path.join(tmpHome, '.codex');
    const previousCodexHome = process.env.CODEX_HOME;
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    delete process.env.CODEX_HOME;
    fs.mkdirSync(codexDir, { recursive: true });

    try {
      const code = await runSetup([
        '--client',
        'codex',
        '--scope',
        'global',
        '--statusline',
        '--no-menubar',
      ]);
      expect(code).toBe(0);
      // No command hook for Codex: the script is never written and no
      // statusLine/HUD integration is added (Codex exposes built-in fields only).
      expect(fs.existsSync(path.join(tmpHome, '.agent-deck', 'bin', 'statusline.sh'))).toBe(
        false,
      );
    } finally {
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
      vi.restoreAllMocks();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('merges Codex guidance into the global AGENTS.md without replacing existing instructions', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-codex-'));
    const codexDir = path.join(tmpHome, '.codex');
    const agentsPath = path.join(codexDir, 'AGENTS.md');
    const previousCodexHome = process.env.CODEX_HOME;
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    delete process.env.CODEX_HOME;
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(agentsPath, '# Personal instructions\n\nKeep this section.\n');

    try {
      const code = await runSetup([
        '--client',
        'codex',
        '--scope',
        'global',
        '--no-statusline',
        '--no-menubar',
      ]);
      expect(code).toBe(0);
      const written = fs.readFileSync(agentsPath, 'utf8');
      expect(written).toContain('# Personal instructions');
      expect(written).toContain('Keep this section.');
      expect(written).toContain('<!-- agent-deck:harness:start -->');
      expect(written).toContain('pure MCP (streamable HTTP)');
      expect(written).toContain('trust the folder');
      expect(written).toContain("binds to the user's default deck");
      expect(written).not.toContain('approve the project agent-deck entry');
      expect(written).not.toContain('mcp-launch');
      expect(written).toContain('<!-- agent-deck:harness:end -->');
    } finally {
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
      vi.restoreAllMocks();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('NOT-565: codex global setup writes the headerless HTTP fallback once, preserving other entries', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-codex-fallback-'));
    const configPath = path.join(tmpHome, '.codex', 'config.toml');
    const previousCodexHome = process.env.CODEX_HOME;
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    delete process.env.CODEX_HOME;
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, '[mcp_servers.other]\nurl = "http://127.0.0.1:9999/mcp"\n');
    const args = [
      '--client',
      'codex',
      '--scope',
      'global',
      '--host',
      '127.0.0.1',
      '--mcp-port',
      '1110',
      '--no-statusline',
      '--no-menubar',
    ];
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const marketplace = { name: 'agent-deck', marketplaceSource: { sourceType: 'git' } };
    const codex = vi.fn<CodexRunner>()
      .mockResolvedValueOnce({ code: 0, stdout: '{"marketplaces":[]}', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: JSON.stringify({ marketplaces: [marketplace] }), stderr: '' });

    try {
      expect(await runSetup(args, codex)).toBe(0);
      expect(codex).toHaveBeenNthCalledWith(2, [
        '--disable', 'remote_plugin', 'plugin', 'marketplace', 'add',
        'https://github.com/not-so-fat/agent-deck.git', '--ref', `v${getAgentDeckVersion()}`,
      ]);
      const written = fs.readFileSync(configPath, 'utf8');
      // Exactly one managed section, presenting the standing-admin header.
      expect(written.match(/\[mcp_servers\.agent-deck\]/g)).toHaveLength(1);
      expect(written).toContain('url = "http://127.0.0.1:1110/mcp"');
      expect(written).toContain(`"x-agent-deck-standing-admin" = "${suiteAdminSecret()}"`);
      expect(written).not.toContain('mcp-launch');
      // Unrelated entries survive byte-equivalent.
      expect(written).toContain('[mcp_servers.other]\nurl = "http://127.0.0.1:9999/mcp"');
      expect(log.mock.calls.flat().join('\n')).toContain('standing-admin header');

      const beforeSecond = fs.readFileSync(configPath, 'utf8');
      expect(await runSetup(args, codex)).toBe(0);
      expect(codex).toHaveBeenCalledTimes(3);
      expect(fs.readFileSync(configPath, 'utf8')).toBe(beforeSecond);
    } finally {
      log.mockRestore();
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
      vi.restoreAllMocks();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('NOT-565: codex project setup writes no host config entry', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-codex-proj-'));
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-codex-projw-'));
    const previousCodexHome = process.env.CODEX_HOME;
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    delete process.env.CODEX_HOME;
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(workspace);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      expect(
        await runSetup([
          '--client',
          'codex',
          '--scope',
          'project',
          '--no-statusline',
          '--no-menubar',
        ]),
      ).toBe(0);
      // Per-folder entries come from `agent-deck use`; setup merges guidance only.
      expect(fs.existsSync(path.join(workspace, '.codex', 'config.toml'))).toBe(false);
      expect(fs.existsSync(path.join(tmpHome, '.codex', 'config.toml'))).toBe(false);
      expect(fs.readFileSync(path.join(workspace, 'AGENTS.md'), 'utf8')).toContain(
        '<!-- agent-deck:harness:start -->',
      );
    } finally {
      cwd.mockRestore();
      log.mockRestore();
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
      vi.restoreAllMocks();
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('NOT-565: claude global setup writes the headerless HTTP fallback once, preserving other entries', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-claude-fallback-'));
    const claudeJson = path.join(tmpHome, '.claude.json');
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    fs.writeFileSync(
      claudeJson,
      `${JSON.stringify({ mcpServers: { memory: { command: 'npx', args: ['-y', 'memory'] } } }, null, 2)}\n`,
    );
    // Force the `claude` CLI miss so setup takes the deterministic file fallback.
    const previousPath = process.env.PATH;
    process.env.PATH = path.join(tmpHome, 'empty-bin');
    const args = [
      '--client',
      'claude',
      '--scope',
      'global',
      '--host',
      '127.0.0.1',
      '--mcp-port',
      '1110',
      '--no-statusline',
      '--no-menubar',
    ];
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      expect(await runSetup(args)).toBe(0);
      const written = JSON.parse(fs.readFileSync(claudeJson, 'utf8')) as {
        mcpServers: Record<string, unknown>;
      };
      // Exact fallback fields only — toEqual fails on any extra field.
      // NOT-1427: Claude's global entry presents the secret through a
      // connect-time headersHelper, never a literal in ~/.claude.json.
      expect(written.mcpServers['agent-deck']).toEqual({
        type: 'http',
        url: 'http://127.0.0.1:1110/mcp',
        headersHelper: expect.stringContaining('mcp-headers-helper'),
      });
      expect(fs.readFileSync(claudeJson, 'utf8')).not.toContain(suiteAdminSecret());
      expect(written.mcpServers.memory).toEqual({ command: 'npx', args: ['-y', 'memory'] });
      expect(fs.readFileSync(claudeJson, 'utf8')).not.toContain('mcp-launch');

      const beforeSecond = fs.readFileSync(claudeJson, 'utf8');
      warn.mockClear();
      expect(await runSetup(args)).toBe(0);
      expect(fs.readFileSync(claudeJson, 'utf8')).toBe(beforeSecond);
      // NOT-1427 repair round 3: an idempotent re-run over an existing
      // entry must not warn 'Claude CLI failed' — the file merge is
      // authoritative and the CLI registration is skipped.
      expect(warn.mock.calls.flat().join('\n')).not.toContain('Claude CLI failed');
    } finally {
      log.mockRestore();
      warn.mockRestore();
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      vi.restoreAllMocks();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  // NOT-1427 repair round 4: when the (fake) `claude` CLI reports the
  // server "already exists" — e.g. its registration lives outside the
  // file merge's view — setup must not warn 'Claude CLI failed'; the
  // deterministic file merge below already wrote the entry.
  it.skipIf(process.platform === 'win32')(
    "NOT-1427 repair round 4: claude setup does not warn 'Claude CLI failed' when the CLI says already exists",
    async () => {
      const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-claude-exists-'));
      const binDir = path.join(tmpHome, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      const fakeClaude = path.join(binDir, 'claude');
      fs.writeFileSync(fakeClaude, '#!/bin/sh\necho "Error: MCP server agent-deck already exists" >&2\nexit 1\n', {
        mode: 0o755,
      });
      vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
      const previousPath = process.env.PATH;
      process.env.PATH = binDir;
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(
          await runSetup([
            '--client',
            'claude',
            '--scope',
            'global',
            '--host',
            '127.0.0.1',
            '--mcp-port',
            '1110',
            '--no-statusline',
            '--no-menubar',
          ]),
        ).toBe(0);
        const written = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude.json'), 'utf8')) as {
          mcpServers: Record<string, unknown>;
        };
        expect(written.mcpServers['agent-deck']).toMatchObject({ type: 'http' });
        expect(warn.mock.calls.flat().join('\n')).not.toContain('Claude CLI failed');
      } finally {
        log.mockRestore();
        warn.mockRestore();
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
        vi.restoreAllMocks();
        fs.rmSync(tmpHome, { recursive: true, force: true });
      }
    },
  );

  // NOT-1427 repair round 5: the CLI may print "already exists" on
  // stdout instead of stderr; either stream must suppress the warning.
  it.skipIf(process.platform === 'win32')(
    "NOT-1427 repair round 5: claude setup does not warn 'Claude CLI failed' when the CLI says already exists on stdout",
    async () => {
      const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-claude-exists-out-'));
      const binDir = path.join(tmpHome, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      const fakeClaude = path.join(binDir, 'claude');
      fs.writeFileSync(fakeClaude, '#!/bin/sh\necho "Error: MCP server agent-deck already exists"\nexit 1\n', {
        mode: 0o755,
      });
      vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
      const previousPath = process.env.PATH;
      process.env.PATH = binDir;
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(
          await runSetup([
            '--client',
            'claude',
            '--scope',
            'global',
            '--host',
            '127.0.0.1',
            '--mcp-port',
            '1111',
            '--no-statusline',
            '--no-menubar',
          ]),
        ).toBe(0);
        const written = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude.json'), 'utf8')) as {
          mcpServers: Record<string, unknown>;
        };
        expect(written.mcpServers['agent-deck']).toMatchObject({ type: 'http' });
        expect(warn.mock.calls.flat().join('\n')).not.toContain('Claude CLI failed');
      } finally {
        log.mockRestore();
        warn.mockRestore();
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
        vi.restoreAllMocks();
        fs.rmSync(tmpHome, { recursive: true, force: true });
      }
    },
  );

  it('NOT-565 repair: claude project setup writes the per-folder header entry, preserving use + other entries', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-claude-proj-'));
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-claude-projw-'));
    execFileSync('git', ['init'], { cwd: workspace, stdio: 'ignore' });
    const projectMcp = path.join(workspace, '.mcp.json');
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(workspace);
    // Pre-existing `agent-deck use` entry plus an unrelated server.
    fs.writeFileSync(
      projectMcp,
      `${JSON.stringify(
        {
          mcpServers: {
            'agent-deck': {
              type: 'http',
              url: 'http://127.0.0.1:1110/mcp',
              headers: { 'x-agent-deck-workspace': workspace, [STANDING_ADMIN_HEADER]: suiteAdminSecret() },
            },
            memory: { command: 'npx', args: ['-y', 'memory'] },
          },
        },
        null,
        2,
      )}\n`,
    );
    // Hide Claude for the file fallback, but keep Git available to the secret guard.
    const previousPath = process.env.PATH;
    const bin = path.join(tmpHome, 'git-only');
    fs.mkdirSync(bin);
    const git = process.platform === 'win32' ? 'git.exe' : 'git';
    const executable = (previousPath ?? '').split(path.delimiter)
      .map(dir => path.resolve(dir, git))
      .find(candidate => fs.existsSync(candidate));
    if (!executable) throw new Error('Git required for project setup fixture');
    fs.symlinkSync(executable, path.join(bin, git));
    process.env.PATH = bin;
    const args = [
      '--client',
      'claude',
      '--scope',
      'project',
      '--host',
      '127.0.0.1',
      '--mcp-port',
      '1110',
      '--no-statusline',
      '--no-menubar',
    ];
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      expect(await runSetup(args)).toBe(0);
      const written = JSON.parse(fs.readFileSync(projectMcp, 'utf8')) as {
        mcpServers: Record<string, unknown>;
      };
      // Same NOT-563 shape `agent-deck use` writes — workspace header kept,
      // so the folder does not fall into the unassigned session.
      expect(written.mcpServers['agent-deck']).toEqual({
        type: 'http',
        url: 'http://127.0.0.1:1110/mcp',
        headers: { 'x-agent-deck-workspace': workspace, [STANDING_ADMIN_HEADER]: suiteAdminSecret() },
      });
      expect(written.mcpServers.memory).toEqual({ command: 'npx', args: ['-y', 'memory'] });

      const beforeSecond = fs.readFileSync(projectMcp, 'utf8');
      expect(await runSetup(args)).toBe(0);
      expect(fs.readFileSync(projectMcp, 'utf8')).toBe(beforeSecond);
    } finally {
      cwd.mockRestore();
      log.mockRestore();
      warn.mockRestore();
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      vi.restoreAllMocks();
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('removes managed legacy stubs in the workspace while keeping the harness and user files', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-cleanup-'));
    const managedCursor = path.join(workspace, '.cursor', 'rules', 'agent-deck-stubs', 'pb_old.mdc');
    const userRule = path.join(workspace, '.cursor', 'rules', 'custom.mdc');
    const managedSkill = path.join(workspace, '.claude', 'skills', 'agent-deck-old', 'SKILL.md');
    const userSkill = path.join(workspace, '.claude', 'skills', 'my-skill', 'SKILL.md');
    fs.mkdirSync(path.dirname(managedCursor), { recursive: true });
    fs.writeFileSync(
      managedCursor,
      '<!-- agent-deck:stub:start pb_old -->\n# legacy\n<!-- agent-deck:stub:end -->\n',
    );
    fs.writeFileSync(userRule, '# user rule\n');
    fs.mkdirSync(path.dirname(managedSkill), { recursive: true });
    fs.writeFileSync(
      managedSkill,
      '<!-- agent-deck:stub:start pb_old -->\n# legacy\n<!-- agent-deck:stub:end -->\n',
    );
    fs.mkdirSync(path.dirname(userSkill), { recursive: true });
    fs.writeFileSync(userSkill, '# user skill\n');

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(workspace);
    let code = -1;
    let logged = '';
    try {
      code = await runSetup([
        '--client',
        'cursor',
        '--scope',
        'project',
        '--no-statusline',
        '--no-menubar',
      ]);
    } finally {
      cwd.mockRestore();
      logged = log.mock.calls.flat().join('\n');
      log.mockRestore();
    }
    expect(code).toBe(0);

    expect(fs.existsSync(managedCursor)).toBe(false);
    expect(fs.existsSync(path.dirname(managedSkill))).toBe(false);
    expect(fs.readFileSync(userRule, 'utf8')).toBe('# user rule\n');
    expect(fs.readFileSync(userSkill, 'utf8')).toBe('# user skill\n');
    const harness = fs.readFileSync(path.join(workspace, '.cursor', 'rules', 'agent-deck.mdc'), 'utf8');
    expect(harness).toContain('<!-- agent-deck:harness:start -->');
    expect(harness).toContain('<!-- agent-deck:harness:end -->');
    expect(logged).toContain('Removed 2 legacy playbook stub(s)');

    // Idempotent: a second run succeeds with no further changes.
    const rerunLog = vi.spyOn(console, 'log').mockImplementation(() => {});
    const rerunCwd = vi.spyOn(process, 'cwd').mockReturnValue(workspace);
    try {
      expect(
        await runSetup([
          '--client',
          'cursor',
          '--scope',
          'project',
          '--no-statusline',
          '--no-menubar',
        ]),
      ).toBe(0);
    } finally {
      rerunCwd.mockRestore();
      rerunLog.mockRestore();
    }
    expect(rerunLog.mock.calls.flat().join('\n')).not.toContain('legacy playbook stub(s)');
    expect(fs.readFileSync(userRule, 'utf8')).toBe('# user rule\n');
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it('names the exact path and fails setup when a managed stub cannot be removed', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-cleanup-fail-'));
    const managedCursor = path.join(workspace, '.cursor', 'rules', 'agent-deck-stubs', 'pb_old.mdc');
    fs.mkdirSync(path.dirname(managedCursor), { recursive: true });
    fs.writeFileSync(
      managedCursor,
      '<!-- agent-deck:stub:start pb_old -->\n# legacy\n<!-- agent-deck:stub:end -->\n',
    );

    const realUnlink = fs.unlinkSync;
    vi.spyOn(fs, 'unlinkSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (String(target) === managedCursor) {
        throw new Error('EACCES: permission denied');
      }
      return (realUnlink as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.unlinkSync);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(workspace);
    let code = -1;
    let errored = '';
    try {
      code = await runSetup([
        '--client',
        'cursor',
        '--scope',
        'project',
        '--no-statusline',
        '--no-menubar',
      ]);
    } finally {
      cwd.mockRestore();
      errored = error.mock.calls.flat().join('\n');
      log.mockRestore();
      vi.restoreAllMocks();
    }
    expect(code).toBe(1);
    expect(errored).toContain(managedCursor);
    // Failure happens before the harness install, so no new files are written.
    expect(fs.existsSync(path.join(workspace, '.cursor', 'rules', 'agent-deck.mdc'))).toBe(false);
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it('setup completion text states the first-turn receipt expectation (NOT-295)', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-receipt-'));
    const previousCodexHome = process.env.CODEX_HOME;
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    delete process.env.CODEX_HOME;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    let code = -1;
    let logged = '';
    try {
      code = await runSetup([
        '--client',
        'codex',
        '--scope',
        'global',
        '--no-statusline',
        '--no-menubar',
      ]);
    } finally {
      logged = log.mock.calls.flat().join('\n');
      log.mockRestore();
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
      vi.restoreAllMocks();
    }
    expect(code).toBe(0);
    // Users learn what the first turn shows and that the transcript
    // receipt — not a workspace badge — is authoritative.
    expect(logged).toContain('First turn: the agent calls get_session_context once and shows exactly one');
    expect(logged).toContain('verbatim display_summary line');
    expect(logged).toContain('authoritative');
    expect(logged).toContain('terminal status lines are optional secondary context');
    // The installed guidance carries the same receipt contract.
    const agents = fs.readFileSync(path.join(tmpHome, '.codex', 'AGENTS.md'), 'utf8');
    expect(agents).toContain('exactly one transcript line');
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it.skipIf(process.platform !== 'darwin')(
    'setup --menubar alone installs only the SwiftBar plugin',
    async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-menubar-'));
    process.env.AGENT_DECK_SWIFTBAR_DIR = tmpDir;
    try {
      const code = await runSetup(['--menubar']);
      expect(code).toBe(0);
      expect(fs.existsSync(path.join(tmpDir, 'agent-deck.3s.sh'))).toBe(true);
    } finally {
      delete process.env.AGENT_DECK_SWIFTBAR_DIR;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  },
  );
});

describe('NOT-387 muse setup', () => {
  const MUSE_ARGS = [
    '--client',
    'muse',
    '--scope',
    'global',
    '--host',
    '127.0.0.1',
    '--mcp-port',
    '1110',
    '--no-statusline',
    '--no-menubar',
  ];

  async function runWithXdg(
    xdg: string | undefined,
    home: string,
    args: string[],
  ): Promise<{ code: number; logged: string }> {
    const previousXdg = process.env.XDG_CONFIG_HOME;
    if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = xdg;
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const code = await runSetup(args);
      return { code, logged: log.mock.calls.flat().join('\n') };
    } finally {
      log.mockRestore();
      vi.restoreAllMocks();
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousXdg;
    }
  }

  it('skips status line for Muse by default and honors explicit flags', () => {
    expect(resolveSetupStatusline('muse')).toBe(false);
    expect(resolveSetupStatusline('muse', false)).toBe(false);
    expect(resolveSetupStatusline('muse', true)).toBe(true);
    expect(resolveSetupMenubar('muse', false)).toBe(false);
  });

  it('lists muse in the missing-client error and keeps claude-desktop project rejected', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await runSetup(['--scope', 'global', '--no-menubar'])).toBe(1);
      expect(error.mock.calls.flat().join('\n')).toContain('muse');
      error.mockClear();
      expect(
        await runSetup(['--client', 'claude-desktop', '--scope', 'project', '--no-menubar']),
      ).toBe(1);
      expect(error.mock.calls.flat().join('\n')).toContain('--scope project is only supported');
    } finally {
      error.mockRestore();
      log.mockRestore();
    }
  });

  it('NOT-570: writes the global headerless HTTP fallback through XDG_CONFIG_HOME idempotently', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-muse-home-'));
    const tmpXdg = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-muse-xdg-'));
    const settingsPath = path.join(tmpXdg, 'muse', 'settings.json');
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(
      settingsPath,
      `${JSON.stringify(
        {
          theme: 'dark',
          mcpServers: {
            memory: { command: 'npx', args: ['-y', 'memory'] },
          },
        },
        null,
        2,
      )}\n`,
    );

    try {
      const first = await runWithXdg(tmpXdg, tmpHome, MUSE_ARGS);
      expect(first.code).toBe(0);
      expect(first.logged).toContain('standing-admin header');
      expect(first.logged).toContain('Unassigned folders land in the explain-only session');
      expect(first.logged).toContain('start a new Muse process');
      expect(first.logged).toContain('/mcp');
      expect(first.logged).toContain('Trust the folder');
      expect(first.logged).toContain('agent-deck use <deck>');
      expect(first.logged).toContain('MCP endpoint → http://127.0.0.1:1110/mcp');
      const written = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
      // Unrelated settings and servers survive parsing byte-equivalent.
      expect(written.theme).toBe('dark');
      expect((written.mcpServers as Record<string, unknown>).memory).toEqual({
        command: 'npx',
        args: ['-y', 'memory'],
      });
      expect(written.schema_version).toBe(1);
      // Exact fallback fields only — toEqual fails on any extra field.
      expect((written.mcpServers as Record<string, unknown>)['agent-deck']).toEqual({
        type: 'http',
        url: 'http://127.0.0.1:1110/mcp',
        headers: { [STANDING_ADMIN_HEADER]: suiteAdminSecret() },
      });
      expect(fs.readFileSync(settingsPath, 'utf8')).not.toContain('mcp-launch');
      // No Muse files leak into the mocked home.
      expect(fs.existsSync(path.join(tmpHome, '.config', 'muse', 'settings.json'))).toBe(false);

      const beforeSecond = fs.readFileSync(settingsPath, 'utf8');
      const second = await runWithXdg(tmpXdg, tmpHome, MUSE_ARGS);
      expect(second.code).toBe(0);
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(beforeSecond);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(tmpXdg, { recursive: true, force: true });
    }
  });

  it('NOT-570: global muse setup replaces the legacy launcher entry outright', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-muse-legacy-'));
    const tmpXdg = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-muse-legacy-xdg-'));
    const settingsPath = path.join(tmpXdg, 'muse', 'settings.json');
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(
      settingsPath,
      `${JSON.stringify(
        {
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
        null,
        2,
      )}\n`,
    );

    try {
      const first = await runWithXdg(tmpXdg, tmpHome, MUSE_ARGS);
      expect(first.code).toBe(0);
      expect(first.logged).toContain('standing-admin header');
      const written = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
      const servers = written.mcpServers as Record<string, unknown>;
      // No leftover stdio fields — a merged entry would be rejected as
      // invalid_transport_combination once the per-folder HTTP entry lands.
      expect(servers['agent-deck']).toEqual({
        type: 'http',
        url: 'http://127.0.0.1:1110/mcp',
        headers: { [STANDING_ADMIN_HEADER]: suiteAdminSecret() },
      });
      expect(servers['agent-deck']).not.toHaveProperty('command');
      expect(servers['agent-deck']).not.toHaveProperty('args');
      expect(servers['agent-deck']).not.toHaveProperty('env');
      expect(servers.memory).toEqual({ command: 'npx', args: ['-y', 'memory'] });
      expect(written.schema_version).toBe(1);
      expect(fs.readFileSync(settingsPath, 'utf8')).not.toContain('mcp-launch');

      const beforeSecond = fs.readFileSync(settingsPath, 'utf8');
      const second = await runWithXdg(tmpXdg, tmpHome, MUSE_ARGS);
      expect(second.code).toBe(0);
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(beforeSecond);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(tmpXdg, { recursive: true, force: true });
    }
  });

  it('NOT-570: global muse setup leaves a custom entry untouched and reports it', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-muse-custom-'));
    const tmpXdg = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-muse-custom-xdg-'));
    const settingsPath = path.join(tmpXdg, 'muse', 'settings.json');
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    const custom = {
      schema_version: 1,
      mcpServers: {
        memory: { command: 'npx', args: ['-y', 'memory'] },
        'agent-deck': { command: 'npx', args: ['-y', 'custom-wrapper'] },
      },
    };
    const original = `${JSON.stringify(custom, null, 2)}\n`;
    fs.writeFileSync(settingsPath, original);
    const previousXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = tmpXdg;
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      expect(await runSetup(MUSE_ARGS)).toBe(0);
      expect(warn.mock.calls.flat().join('\n')).toContain('left custom agent-deck entry unchanged');
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(original);
    } finally {
      log.mockRestore();
      warn.mockRestore();
      vi.restoreAllMocks();
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousXdg;
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(tmpXdg, { recursive: true, force: true });
    }
  });

  it('NOT-570: global muse setup warns on a legacy launcher .mcp.json in cwd and leaves it untouched', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-muse-projwarn-home-'));
    const tmpXdg = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-muse-projwarn-xdg-'));
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-muse-projwarn-ws-'));
    const settingsPath = path.join(tmpXdg, 'muse', 'settings.json');
    const mcpPath = path.join(workspace, '.mcp.json');
    const original = `${JSON.stringify(
      {
        mcpServers: {
          'agent-deck': {
            command: 'agent-deck',
            args: ['mcp-launch'],
            env: { AGENT_DECK_MCP_PORT: '1110', AGENT_DECK_HOST: '127.0.0.1' },
          },
        },
      },
      null,
      2,
    )}\n`;
    fs.writeFileSync(mcpPath, original);
    const previousXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = tmpXdg;
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(workspace);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await runSetup(MUSE_ARGS)).toBe(0);
      const warned = warn.mock.calls.flat().join('\n');
      expect(warned).toContain(mcpPath);
      expect(warned).toContain('invalid_transport_combination');
      expect(warned).toContain('agent-deck use <deck>');
      // The project file is only reported, never rewritten by global setup.
      expect(fs.readFileSync(mcpPath, 'utf8')).toBe(original);
      const written = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
      expect((written.mcpServers as Record<string, unknown>)['agent-deck']).toEqual({
        type: 'http',
        url: 'http://127.0.0.1:1110/mcp',
        headers: { [STANDING_ADMIN_HEADER]: suiteAdminSecret() },
      });
    } finally {
      cwd.mockRestore();
      log.mockRestore();
      warn.mockRestore();
      vi.restoreAllMocks();
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousXdg;
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(tmpXdg, { recursive: true, force: true });
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('NOT-570: global muse setup stays silent when cwd .mcp.json holds the HTTP entry or is absent', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-muse-projok-home-'));
    const tmpXdg = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-muse-projok-xdg-'));
    const httpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-muse-projok-http-'));
    const emptyWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-muse-projok-empty-'));
    fs.writeFileSync(
      path.join(httpWorkspace, '.mcp.json'),
      `${JSON.stringify(
        {
          mcpServers: {
            'agent-deck': {
              type: 'http',
              url: 'http://127.0.0.1:1110/mcp',
              headers: { 'x-agent-deck-workspace': httpWorkspace, [STANDING_ADMIN_HEADER]: suiteAdminSecret() },
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    const previousXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = tmpXdg;
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(httpWorkspace);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await runSetup(MUSE_ARGS)).toBe(0);
      expect(warn).not.toHaveBeenCalled();
      cwd.mockReturnValue(emptyWorkspace);
      expect(await runSetup(MUSE_ARGS)).toBe(0);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      cwd.mockRestore();
      log.mockRestore();
      warn.mockRestore();
      vi.restoreAllMocks();
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousXdg;
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(tmpXdg, { recursive: true, force: true });
      fs.rmSync(httpWorkspace, { recursive: true, force: true });
      fs.rmSync(emptyWorkspace, { recursive: true, force: true });
    }
  });

  it('NOT-388/NOT-425: clean global muse setup installs four skills, second run changes nothing', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-muse-skills-home-'));
    const tmpXdg = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-muse-skills-xdg-'));
    const snapshot = (dir: string): Map<string, string> => {
      const out = new Map<string, string>();
      const walk = (current: string) => {
        if (!fs.existsSync(current)) return;
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
          const full = path.join(current, entry.name);
          if (entry.isDirectory()) walk(full);
          else out.set(path.relative(dir, full), fs.readFileSync(full, 'utf8'));
        }
      };
      walk(dir);
      return out;
    };
    try {
      const first = await runWithXdg(tmpXdg, tmpHome, MUSE_ARGS);
      expect(first.code).toBe(0);
      for (const id of ['agent-deck-session', 'agent-deck-playbooks', 'agent-deck-setup', 'agent-deck-run']) {
        const skillPath = path.join(tmpXdg, 'muse', 'skills', id, 'SKILL.md');
        expect(fs.existsSync(skillPath)).toBe(true);
        const content = fs.readFileSync(skillPath, 'utf8');
        expect(content).toContain(`name: ${id}`);
        expect(content).toContain('<!-- agent-deck:managed-skill -->');
      }
      const before = snapshot(path.join(tmpXdg, 'muse'));
      expect(before.size).toBeGreaterThanOrEqual(5); // settings.json + 4 skills
      const second = await runWithXdg(tmpXdg, tmpHome, MUSE_ARGS);
      expect(second.code).toBe(0);
      expect(snapshot(path.join(tmpXdg, 'muse'))).toEqual(before);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(tmpXdg, { recursive: true, force: true });
    }
  });

  it('NOT-388: muse skill collision exits 1, names the path, and leaves bytes unchanged', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-muse-coll-home-'));
    const tmpXdg = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-muse-coll-xdg-'));
    const collisionPath = path.join(tmpXdg, 'muse', 'skills', 'agent-deck-setup', 'SKILL.md');
    fs.mkdirSync(path.dirname(collisionPath), { recursive: true });
    const userBytes = '# My own setup notes\n\nKeep me.\n';
    fs.writeFileSync(collisionPath, userBytes, 'utf8');
    const previousXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = tmpXdg;
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await runSetup(MUSE_ARGS)).toBe(1);
      const errored = error.mock.calls.flat().join('\n');
      expect(errored).toContain(collisionPath);
      expect(errored).toContain('agent-deck setup --client muse');
      expect(fs.readFileSync(collisionPath, 'utf8')).toBe(userBytes);
      expect(fs.existsSync(path.join(tmpXdg, 'muse', 'skills', 'agent-deck-session'))).toBe(false);
    } finally {
      error.mockRestore();
      log.mockRestore();
      vi.restoreAllMocks();
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousXdg;
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(tmpXdg, { recursive: true, force: true });
    }
  });

  it('falls back to ~/.config/muse when XDG_CONFIG_HOME is unset', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-muse-fallback-'));
    const settingsPath = path.join(tmpHome, '.config', 'muse', 'settings.json');
    try {
      const { code } = await runWithXdg(undefined, tmpHome, MUSE_ARGS);
      expect(code).toBe(0);
      const written = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
      expect(written.schema_version).toBe(1);
      expect((written.mcpServers as Record<string, unknown>)['agent-deck']).toEqual({
        type: 'http',
        url: 'http://127.0.0.1:1110/mcp',
        headers: { [STANDING_ADMIN_HEADER]: suiteAdminSecret() },
      });
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('NOT-572: project muse setup writes the headed HTTP entry, not the launcher', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-muse-project-'));
    execFileSync('git', ['init'], { cwd: workspace, stdio: 'ignore' });
    const mcpPath = path.join(workspace, '.mcp.json');
    fs.writeFileSync(
      mcpPath,
      `${JSON.stringify({ mcpServers: { memory: { command: 'npx', args: ['-y', 'memory'] } } }, null, 2)}\n`,
    );
    const args = [
      '--client',
      'muse',
      '--scope',
      'project',
      '--host',
      '127.0.0.1',
      '--mcp-port',
      '1110',
      '--no-statusline',
      '--no-menubar',
    ];
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(workspace);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await runSetup(args)).toBe(0);
      // The retired launcher write and its invalid_transport_combination
      // warning are gone: the project entry is the same headed HTTP shape
      // `use` writes, so nothing warns.
      expect(warn).not.toHaveBeenCalled();
      const written = JSON.parse(fs.readFileSync(mcpPath, 'utf8')) as Record<string, unknown>;
      // Exact per-folder HTTP shape — toEqual fails on any extra field.
      expect(written).toEqual({
        mcpServers: {
          memory: { command: 'npx', args: ['-y', 'memory'] },
          'agent-deck': {
            type: 'http',
            url: 'http://127.0.0.1:1110/mcp',
            headers: { 'x-agent-deck-workspace': workspace, [STANDING_ADMIN_HEADER]: suiteAdminSecret() },
          },
        },
      });
      expect(fs.readFileSync(mcpPath, 'utf8')).not.toContain('mcp-launch');
      // Project harness merges root AGENTS.md; no Cursor/Claude-only files.
      expect(fs.existsSync(path.join(workspace, '.cursor'))).toBe(false);
      expect(fs.existsSync(path.join(workspace, 'CLAUDE.md'))).toBe(false);
      const agentsPath = path.join(workspace, 'AGENTS.md');
      expect(fs.existsSync(agentsPath)).toBe(true);
      const agents = fs.readFileSync(agentsPath, 'utf8');
      expect(agents).toContain('<!-- agent-deck:harness:start -->');
      expect(agents).toContain('call `get_session_context` once');
      expect(agents).toContain('display_summary');

      const beforeSecond = fs.readFileSync(mcpPath, 'utf8');
      const agentsBefore = fs.readFileSync(agentsPath, 'utf8');
      expect(await runSetup(args)).toBe(0);
      expect(fs.readFileSync(mcpPath, 'utf8')).toBe(beforeSecond);
      expect(fs.readFileSync(agentsPath, 'utf8')).toBe(agentsBefore);
    } finally {
      cwd.mockRestore();
      log.mockRestore();
      warn.mockRestore();
      vi.restoreAllMocks();
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('NOT-572: project muse setup replaces a legacy launcher shape with the headed HTTP entry', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-muse-projleg-'));
    execFileSync('git', ['init'], { cwd: workspace, stdio: 'ignore' });
    const mcpPath = path.join(workspace, '.mcp.json');
    // What an older project-scope setup wrote: the retired Muse launcher shape.
    fs.writeFileSync(
      mcpPath,
      `${JSON.stringify(
        {
          mcpServers: {
            memory: { command: 'npx', args: ['-y', 'memory'] },
            'agent-deck': {
              command: 'agent-deck',
              args: ['mcp-launch'],
              env: { AGENT_DECK_MCP_PORT: '9999', AGENT_DECK_HOST: '127.0.0.1' },
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    const args = [
      '--client',
      'muse',
      '--scope',
      'project',
      '--host',
      '127.0.0.1',
      '--mcp-port',
      '1110',
      '--no-statusline',
      '--no-menubar',
    ];
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(workspace);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await runSetup(args)).toBe(0);
      expect(warn).not.toHaveBeenCalled();
      const written = JSON.parse(fs.readFileSync(mcpPath, 'utf8')) as Record<string, unknown>;
      const servers = written.mcpServers as Record<string, unknown>;
      // No leftover stdio fields — the launcher shape is gone outright.
      expect(servers['agent-deck']).toEqual({
        type: 'http',
        url: 'http://127.0.0.1:1110/mcp',
        headers: { 'x-agent-deck-workspace': workspace, [STANDING_ADMIN_HEADER]: suiteAdminSecret() },
      });
      expect(servers['agent-deck']).not.toHaveProperty('command');
      expect(servers.memory).toEqual({ command: 'npx', args: ['-y', 'memory'] });
      expect(fs.readFileSync(mcpPath, 'utf8')).not.toContain('mcp-launch');
    } finally {
      cwd.mockRestore();
      log.mockRestore();
      warn.mockRestore();
      vi.restoreAllMocks();
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('leaves settings untouched and exits 1 on an incompatible schema_version', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-muse-schema-'));
    const tmpXdg = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-setup-muse-sxdg-'));
    const settingsPath = path.join(tmpXdg, 'muse', 'settings.json');
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    const original = `${JSON.stringify(
      {
        schema_version: 2,
        mcpServers: { memory: { command: 'npx', args: ['-y', 'memory'] } },
      },
      null,
      2,
    )}\n`;
    fs.writeFileSync(settingsPath, original);
    const previousXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = tmpXdg;
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await runSetup(MUSE_ARGS)).toBe(1);
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(original);
      const errored = error.mock.calls.flat().join('\n');
      expect(errored).toContain(settingsPath);
      expect(errored).toContain('expected 1');
    } finally {
      error.mockRestore();
      log.mockRestore();
      vi.restoreAllMocks();
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousXdg;
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(tmpXdg, { recursive: true, force: true });
    }
  });
});

describe('NOT-1427 standing-admin setup entries', () => {
  const SECRET = 'not1427-temp-home-admin-secret-0123456789ab';

  function tempHomeWithSecret(prefix: string): { tmpHome: string; home: string; deckHome: string } {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    // Sibling roots: the deck home must not sit under the mocked homedir
    // (the test-home guard would read it as the real store).
    const home = path.join(tmpHome, 'home');
    const deckHome = path.join(tmpHome, 'deck-home');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(deckHome, { recursive: true });
    fs.writeFileSync(path.join(deckHome, 'admin-secret'), `${SECRET}\n`, { mode: 0o600 });
    process.env.AGENT_DECK_HOME = deckHome;
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    return { tmpHome, home, deckHome };
  }

  function withSavedEnv<T>(fn: () => Promise<T>): Promise<T> {
    const saved = {
      deckHome: process.env.AGENT_DECK_HOME,
      codexHome: process.env.CODEX_HOME,
      xdg: process.env.XDG_CONFIG_HOME,
      path: process.env.PATH,
      adminSecret: process.env.AGENT_DECK_ADMIN_SECRET,
    };
    return fn().finally(() => {
      for (const [key, value] of [
        ['AGENT_DECK_HOME', saved.deckHome],
        ['CODEX_HOME', saved.codexHome],
        ['XDG_CONFIG_HOME', saved.xdg],
        ['PATH', saved.path],
        ['AGENT_DECK_ADMIN_SECRET', saved.adminSecret],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      vi.restoreAllMocks();
    });
  }

  it('cursor: global entry presents the temp-home admin secret, repairs a headerless entry, mode 600, idempotent', async () => {
    await withSavedEnv(async () => {
      const { tmpHome, home } = tempHomeWithSecret('agent-deck-not1427-cursor-');
      const cursorMcp = path.join(home, '.cursor', 'mcp.json');
      fs.mkdirSync(path.dirname(cursorMcp), { recursive: true });
      // Compact, non-canonical formatting on purpose: setup must splice
      // only the agent-deck entry and leave every unrelated byte (the
      // memory entry, its \u00e9 escape, the spacing) untouched.
      const original =
        '{"mcpServers": {"memory": {"command":"npx","args":["-y","memory","caf\\u00e9"]}, "agent-deck": {"url":"http://127.0.0.1:1110/mcp"}}}\n';
      fs.writeFileSync(cursorMcp, original);
      fs.chmodSync(cursorMcp, 0o644);
      const args = ['--client', 'cursor', '--scope', 'global', '--host', '127.0.0.1', '--mcp-port', '1110', '--no-statusline', '--no-menubar'];
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        expect(await runSetup(args)).toBe(0);
        // Secrecy/permission invariant FIRST (focused red-first proof): a
        // literal-secret config starts mode 644 and must end mode 600,
        // and the secret value must appear in no output. On the pre-fix
        // code this fails on the mode assertion itself (420 != 384),
        // before any header assertion is reached.
        expect(fs.statSync(cursorMcp).mode & 0o777).toBe(0o600);
        const shown = [
          ...log.mock.calls.flat(),
          ...warn.mock.calls.flat(),
          ...error.mock.calls.flat(),
        ].join('\n');
        expect(shown).not.toContain(SECRET);
        // Byte preservation: everything before the agent-deck key and the
        // unrelated memory entry are exactly as they were.
        const writtenText = fs.readFileSync(cursorMcp, 'utf8');
        expect(writtenText.slice(0, writtenText.indexOf('"agent-deck"'))).toBe(
          original.slice(0, original.indexOf('"agent-deck"')),
        );
        expect(writtenText).toContain('{"command":"npx","args":["-y","memory","caf\\u00e9"]}');
        const written = JSON.parse(writtenText) as {
          mcpServers: Record<string, unknown>;
        };
        // The headers object is exactly what Cursor sends on connect.
        expect(written.mcpServers['agent-deck']).toEqual({
          url: 'http://127.0.0.1:1110/mcp',
          headers: { [STANDING_ADMIN_HEADER]: SECRET },
        });
        expect(written.mcpServers.memory).toEqual({ command: 'npx', args: ['-y', 'memory', 'café'] });
        const before = fs.readFileSync(cursorMcp, 'utf8');
        expect(await runSetup(args)).toBe(0);
        expect(fs.readFileSync(cursorMcp, 'utf8')).toBe(before);
      } finally {
        fs.rmSync(tmpHome, { recursive: true, force: true });
      }
    });
  });

  it('codex: global entry presents the temp-home admin secret, repairs a headerless entry, mode 600, idempotent, secret never in argv/logs', async () => {
    await withSavedEnv(async () => {
      const { tmpHome, home } = tempHomeWithSecret('agent-deck-not1427-codex-');
      delete process.env.CODEX_HOME;
      const configPath = path.join(home, '.codex', 'config.toml');
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(
        configPath,
        '[mcp_servers.other]\nurl = "http://127.0.0.1:9999/mcp"\n\n[mcp_servers.agent-deck]\nurl = "http://127.0.0.1:1110/mcp"\n',
      );
      const args = ['--client', 'codex', '--scope', 'global', '--host', '127.0.0.1', '--mcp-port', '1110', '--no-statusline', '--no-menubar'];
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const marketplace = { name: 'agent-deck', marketplaceSource: { sourceType: 'git' } };
      const codex = vi.fn<CodexRunner>()
        .mockResolvedValueOnce({ code: 0, stdout: '{"marketplaces":[]}', stderr: '' })
        .mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' })
        .mockResolvedValueOnce({ code: 0, stdout: JSON.stringify({ marketplaces: [marketplace] }), stderr: '' });
      try {
        expect(await runSetup(args, codex)).toBe(0);
        const written = fs.readFileSync(configPath, 'utf8');
        expect(written).toContain('url = "http://127.0.0.1:1110/mcp"');
        expect(written).toContain(`"x-agent-deck-standing-admin" = "${SECRET}"`);
        expect(written).toContain('[mcp_servers.other]\nurl = "http://127.0.0.1:9999/mcp"');
        expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
        const shown = [...log.mock.calls.flat(), ...warn.mock.calls.flat()].join('\n');
        expect(shown).not.toContain(SECRET);
        expect(JSON.stringify(codex.mock.calls)).not.toContain(SECRET);
        const before = fs.readFileSync(configPath, 'utf8');
        expect(await runSetup(args, codex)).toBe(0);
        expect(fs.readFileSync(configPath, 'utf8')).toBe(before);
        expect(JSON.stringify(codex.mock.calls)).not.toContain(SECRET);
      } finally {
        fs.rmSync(tmpHome, { recursive: true, force: true });
      }
    });
  });

  it('claude: global entry presents the secret via a connect-time headersHelper — no literal, no argv, idempotent, repairs headerless, fresh home creates the secret', async () => {
    await withSavedEnv(async () => {
      const { tmpHome, home, deckHome } = tempHomeWithSecret('agent-deck-not1427-claude-');
      // Genuinely fresh home: no admin-secret file and no env override.
      // Setup alone must create the secret before installing the helper,
      // or the helper would emit an empty standing-admin header.
      fs.rmSync(path.join(deckHome, 'admin-secret'));
      delete process.env.AGENT_DECK_ADMIN_SECRET;
      const claudeJson = path.join(home, '.claude.json');
      // Compact formatting: only the agent-deck entry may change bytes.
      const claudeOriginal =
        '{"mcpServers":{"memory":{"command":"npx","args":["-y","memory"]},"agent-deck":{"type":"http","url":"http://127.0.0.1:1110/mcp"}}}\n';
      fs.writeFileSync(claudeJson, claudeOriginal);
      const realPath = process.env.PATH;
      process.env.PATH = path.join(home, 'empty-bin');
      const args = ['--client', 'claude', '--scope', 'global', '--host', '127.0.0.1', '--mcp-port', '1110', '--no-statusline', '--no-menubar'];
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(await runSetup(args)).toBe(0);
        const written = JSON.parse(fs.readFileSync(claudeJson, 'utf8')) as {
          mcpServers: Record<string, unknown>;
        };
        const helperPath = path.join(deckHome, 'mcp-headers-helper');
        expect(written.mcpServers['agent-deck']).toEqual({
          type: 'http',
          url: 'http://127.0.0.1:1110/mcp',
          headersHelper: helperPath,
        });
        expect(written.mcpServers.memory).toEqual({ command: 'npx', args: ['-y', 'memory'] });
        const claudeWrittenText = fs.readFileSync(claudeJson, 'utf8');
        expect(claudeWrittenText.slice(0, claudeWrittenText.indexOf('"agent-deck"'))).toBe(
          claudeOriginal.slice(0, claudeOriginal.indexOf('"agent-deck"')),
        );
        // Fresh-home proof: setup created the admin secret file (mode
        // 600) before installing the helper; the helper must emit
        // exactly that secret, never an empty header.
        const generatedSecretPath = path.join(deckHome, 'admin-secret');
        const generatedSecret = fs.readFileSync(generatedSecretPath, 'utf8').trim();
        expect(generatedSecret.length).toBeGreaterThanOrEqual(32);
        expect(generatedSecret).not.toBe(SECRET);
        expect(fs.statSync(generatedSecretPath).mode & 0o777).toBe(0o600);
        // No literal copy anywhere in the client config or the helper.
        expect(fs.readFileSync(claudeJson, 'utf8')).not.toContain(generatedSecret);
        const helper = fs.readFileSync(helperPath, 'utf8');
        expect(helper).not.toContain(generatedSecret);
        expect(fs.statSync(helperPath).mode & 0o100).toBeTruthy();
        // Building the request the way Claude Code does — run the helper
        // (with node's own PATH restored for its shebang).
        const helperHeaders = JSON.parse(
          execFileSync(helperPath, [], {
            encoding: 'utf8',
            env: { ...process.env, PATH: realPath },
          }),
        ) as Record<string, string>;
        expect(helperHeaders).toEqual({ [STANDING_ADMIN_HEADER]: generatedSecret });
        const shown = [...log.mock.calls.flat(), ...warn.mock.calls.flat()].join('\n');
        expect(shown).not.toContain(generatedSecret);
        const before = fs.readFileSync(claudeJson, 'utf8');
        expect(await runSetup(args)).toBe(0);
        expect(fs.readFileSync(claudeJson, 'utf8')).toBe(before);
        expect(fs.readFileSync(helperPath, 'utf8')).toBe(helper);
      } finally {
        fs.rmSync(tmpHome, { recursive: true, force: true });
      }
    });
  });

  it('muse: global entry presents the temp-home admin secret, repairs a headerless entry, mode 600, idempotent', async () => {
    await withSavedEnv(async () => {
      const { tmpHome } = tempHomeWithSecret('agent-deck-not1427-muse-');
      const xdg = path.join(tmpHome, 'xdg');
      const settingsPath = path.join(xdg, 'muse', 'settings.json');
      process.env.XDG_CONFIG_HOME = xdg;
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      // Tab-indented, non-canonical: unrelated bytes must survive setup.
      const museOriginal =
        '{\n\t"theme": "dark",\n\t"schema_version": 1,\n\t"mcpServers": {\n\t\t"memory": {"command":"npx","args":["-y","memory"]},\n\t\t"agent-deck": {"type":"http","url":"http://127.0.0.1:1110/mcp"}\n\t}\n}\n';
      fs.writeFileSync(settingsPath, museOriginal);
      const args = ['--client', 'muse', '--scope', 'global', '--host', '127.0.0.1', '--mcp-port', '1110', '--no-statusline', '--no-menubar'];
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(await runSetup(args)).toBe(0);
        const written = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
        const servers = written.mcpServers as Record<string, unknown>;
        expect(servers['agent-deck']).toEqual({
          type: 'http',
          url: 'http://127.0.0.1:1110/mcp',
          headers: { [STANDING_ADMIN_HEADER]: SECRET },
        });
        expect(servers.memory).toEqual({ command: 'npx', args: ['-y', 'memory'] });
        expect(written.theme).toBe('dark');
        expect(written.schema_version).toBe(1);
        const museWrittenText = fs.readFileSync(settingsPath, 'utf8');
        expect(museWrittenText.slice(0, museWrittenText.indexOf('"agent-deck"'))).toBe(
          museOriginal.slice(0, museOriginal.indexOf('"agent-deck"')),
        );
        expect(fs.statSync(settingsPath).mode & 0o777).toBe(0o600);
        const shown = [...log.mock.calls.flat(), ...warn.mock.calls.flat()].join('\n');
        expect(shown).not.toContain(SECRET);
        const before = fs.readFileSync(settingsPath, 'utf8');
        expect(await runSetup(args)).toBe(0);
        expect(fs.readFileSync(settingsPath, 'utf8')).toBe(before);
      } finally {
        fs.rmSync(tmpHome, { recursive: true, force: true });
      }
    });
  });
});
