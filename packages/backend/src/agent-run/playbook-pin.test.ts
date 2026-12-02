/**
 * NOT-537: the run's playbook pin reaches the agent's MCP connection through
 * each client's explicit per-run override — never through inherited process
 * env, which MCP servers started with a restricted env never see. Codex
 * carries the pin as a `-c mcp_servers.agent-deck` argv override; Claude
 * passes an inline `mcpServers` entry to the SDK; Cursor carries it as a
 * header in the worker home's per-run MCP entry and Muse as a header in the
 * per-session admission entry (NOT-671, NOT-735). NOT-566: the codex/claude
 * overrides are pure HTTP (workspace + pin headers), with no launcher
 * process involved.
 */
import { describe, expect, it } from 'vitest';

import { formatRunPlaybookPin, PLAYBOOK_PIN_ENV_VAR } from './adapter';
import {
  buildClaudePinMcpServer,
  buildClaudeRunMcpServer,
  CLAUDE_LAUNCH_DECK_HEADER,
  CLAUDE_PIN_PLAYBOOK_PIN_HEADER,
  CLAUDE_PIN_WORKSPACE_HEADER,
  createClaudeAdapter,
  type RunQueryOptions,
} from './claude';
import {
  buildCodexArgv,
  buildCodexPinConfigOverride,
  CODEX_LAUNCH_DECK_HEADER,
  CODEX_PIN_PLAYBOOK_PIN_HEADER,
  CODEX_PIN_WORKSPACE_HEADER,
  createCodexAdapter,
} from './codex';
import {
  buildCursorWorkerMcpEntry,
  createCursorAdapter,
  CURSOR_WORKER_LAUNCH_DECK_HEADER,
  CURSOR_WORKER_PLAYBOOK_PIN_HEADER,
  CURSOR_WORKER_WORKSPACE_HEADER,
} from './cursor';
import { createMuseAdapter } from './muse';
import {
  buildMuseSessionMcpEntry,
  MUSE_WORKER_LAUNCH_DECK_HEADER,
  MUSE_WORKER_PLAYBOOK_PIN_HEADER,
  MUSE_WORKER_WORKSPACE_HEADER,
} from './muse-serve';

const PIN = { playbookId: 'pb_baseline', versionId: '123e4567-e89b-42d3-a456-426614174000' };
const PIN_VALUE = 'pb_baseline=123e4567-e89b-42d3-a456-426614174000';

function emptyLines(): AsyncIterable<string> {
  return (async function* (): AsyncGenerator<string> {})();
}

async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  // The pin is captured at spawn/query time; stream outcome is irrelevant.
  try {
    for await (const _event of stream) {
      // consume
    }
  } catch {
    // Fake children carry no valid client output — expected here.
  }
}

describe('playbook pin carriage (NOT-537)', () => {
  it('formats the pin value', () => {
    expect(formatRunPlaybookPin(PIN)).toBe(PIN_VALUE);
    expect(PLAYBOOK_PIN_ENV_VAR).toBe('AGENT_DECK_PLAYBOOK_PIN');
  });

  it('codex builds a full pure-HTTP mcp_servers override carrying the pin', () => {
    const override = buildCodexPinConfigOverride(PIN, '/work/repo', { port: '1110', host: '127.0.0.1' });
    expect(override).toContain('mcp_servers.agent-deck={url="http://127.0.0.1:1110/mcp",');
    expect(override).toContain('"x-agent-deck-workspace"="/work/repo"');
    expect(override).toContain(`"${CODEX_PIN_PLAYBOOK_PIN_HEADER}"="${PIN_VALUE}"`);
    // NOT-672: the same table carries the enforcement half.
    expect(override).toContain('default_tools_approval_mode="approve"');
    expect(override).toContain('enabled_tools=[');
    expect(override).toContain('"get_run"={approval_mode="approve"}');
  });

  it('codex pin header names match the shared contract', () => {
    expect(CODEX_PIN_WORKSPACE_HEADER).toBe('x-agent-deck-workspace');
    expect(CODEX_PIN_PLAYBOOK_PIN_HEADER).toBe('x-agent-deck-playbook-pin');
    expect(CLAUDE_PIN_WORKSPACE_HEADER).toBe('x-agent-deck-workspace');
    expect(CLAUDE_PIN_PLAYBOOK_PIN_HEADER).toBe('x-agent-deck-playbook-pin');
  });

  it('codex puts the pin override on start and resume argv, and always passes -c', () => {
    const start = buildCodexArgv({
      prompt: 'hi',
      tools: 'readonly',
      insideGitRepo: true,
      playbookPin: PIN,
      workspaceRoot: '/work/repo',
    });
    const flag = start.indexOf('-c');
    expect(flag).toBeGreaterThan(-1);
    expect(start[flag + 1]).toContain(`"${CODEX_PIN_PLAYBOOK_PIN_HEADER}"="${PIN_VALUE}"`);
    expect(start[flag + 1]).toContain(`"${CODEX_PIN_WORKSPACE_HEADER}"="/work/repo"`);
    expect(start[flag + 1]).not.toContain('mcp-launch');
    // Before the `--` terminator, so codex parses it as an option.
    expect(flag).toBeLessThan(start.indexOf('--'));

    const resume = buildCodexArgv({
      prompt: 'hi',
      tools: 'readonly',
      insideGitRepo: true,
      resumeId: 'thread-1',
      playbookPin: PIN,
      workspaceRoot: '/work/repo',
    });
    expect(resume).toContain('-c');
    expect(resume[resume.indexOf('-c') + 1]).toContain(PIN_VALUE);

    // NOT-672: the per-run MCP table and approval policy ride on every run,
    // pinned or not.
    const unpinned = buildCodexArgv({
      prompt: 'hi',
      tools: 'readonly',
      insideGitRepo: true,
      workspaceRoot: '/work/repo',
    });
    expect(unpinned.filter((arg) => arg === '-c')).toHaveLength(2);
    expect(unpinned[unpinned.indexOf('-c') + 1]).toContain('mcp_servers.agent-deck={');
  });

  it('codex fails closed without a workspace root', () => {
    expect(() =>
      buildCodexArgv({
        prompt: 'hi',
        tools: 'readonly',
        insideGitRepo: true,
        playbookPin: PIN,
        workspaceRoot: '' as unknown as string,
      }),
    ).toThrow(/without workspaceRoot/);
  });

  it('codex start passes the pin argv and no pin env to the child', async () => {
    const seenArgv: string[][] = [];
    const seenEnv: Array<NodeJS.ProcessEnv | undefined> = [];
    const adapter = createCodexAdapter({
      spawn: (_bin, argv, opts) => {
        seenArgv.push(argv);
        seenEnv.push(opts.env);
        return { stdout: emptyLines(), wait: async () => ({ code: 0, stderrTail: '' }) };
      },
      isGitRepo: () => true,
    });

    await drain(adapter.start({ cwd: '/tmp', prompt: 'hi', tools: 'readonly', playbookPin: PIN }));
    expect(seenArgv).toHaveLength(1);
    expect(seenArgv[0].join(' ')).toContain(PIN_VALUE);
    // The `-c` override is the only carrier: no env juggling on the child.
    expect(seenEnv[0]?.[PLAYBOOK_PIN_ENV_VAR]).toBeUndefined();
  });

  it('claude builds an inline pure-HTTP agent-deck server carrying the pin', () => {
    expect(buildClaudePinMcpServer(PIN, '/work/repo', {})).toEqual({
      type: 'http',
      url: 'http://127.0.0.1:1110/mcp',
      headers: {
        'x-agent-deck-workspace': '/work/repo',
        'x-agent-deck-playbook-pin': PIN_VALUE,
      },
    });
  });

  it('claude passes the pinned server plus strictMcpConfig, and always isolates MCP', async () => {
    const seenOptions: RunQueryOptions[] = [];
    const adapter = createClaudeAdapter({
      query: (params) => {
        seenOptions.push(params.options);
        return (async function* () {
          yield { type: 'result', subtype: 'success', session_id: 'ses_1', result: 'ok' };
        })();
      },
    });

    const previousPin = process.env[PLAYBOOK_PIN_ENV_VAR];
    const previousPort = process.env.AGENT_DECK_MCP_PORT;
    const previousHost = process.env.AGENT_DECK_HOST;
    delete process.env[PLAYBOOK_PIN_ENV_VAR];
    delete process.env.AGENT_DECK_MCP_PORT;
    delete process.env.AGENT_DECK_HOST;
    try {
      await drain(adapter.start({ cwd: '/tmp', prompt: 'hi', tools: 'readonly', playbookPin: PIN }));
      expect(seenOptions).toHaveLength(1);
      expect(seenOptions[0].strictMcpConfig).toBe(true);
      expect(seenOptions[0].mcpServers?.['agent-deck']).toEqual({
        type: 'http',
        url: 'http://127.0.0.1:1110/mcp',
        headers: {
          'x-agent-deck-workspace': '/tmp',
          'x-agent-deck-playbook-pin': PIN_VALUE,
        },
      });
      // No global env mutation: the SDK option is the only carrier.
      expect(process.env[PLAYBOOK_PIN_ENV_VAR]).toBeUndefined();

      seenOptions.length = 0;
      await drain(adapter.start({ cwd: '/tmp', prompt: 'hi', tools: 'readonly' }));
      expect(seenOptions).toHaveLength(1);
      // NOT-672: the inline worker server rides on every run (pin or not),
      // and strictMcpConfig keeps it the only connected server.
      expect(seenOptions[0].strictMcpConfig).toBe(true);
      expect(seenOptions[0].mcpServers?.['agent-deck']).toEqual({
        type: 'http',
        url: 'http://127.0.0.1:1110/mcp',
        headers: { 'x-agent-deck-workspace': '/tmp' },
      });
    } finally {
      if (previousPin === undefined) {
        delete process.env[PLAYBOOK_PIN_ENV_VAR];
      } else {
        process.env[PLAYBOOK_PIN_ENV_VAR] = previousPin;
      }
      if (previousPort === undefined) {
        delete process.env.AGENT_DECK_MCP_PORT;
      } else {
        process.env.AGENT_DECK_MCP_PORT = previousPort;
      }
      if (previousHost === undefined) {
        delete process.env.AGENT_DECK_HOST;
      } else {
        process.env.AGENT_DECK_HOST = previousHost;
      }
    }
  });

  it('cursor accepts a pin and carries it in the worker MCP entry (NOT-671)', () => {
    const adapter = createCursorAdapter();
    expect(
      adapter.planStart({ cwd: '/tmp', prompt: 'hi', tools: 'readonly', playbookPin: PIN }),
    ).toEqual({ ok: true, trustOverride: true });
    expect(
      adapter.planStart({ cwd: '/tmp', prompt: 'hi', tools: 'readonly' }),
    ).toEqual({ ok: true, trustOverride: true });
    expect(buildCursorWorkerMcpEntry({ workspaceRoot: '/tmp', playbookPin: PIN })).toEqual({
      url: 'http://127.0.0.1:1110/mcp',
      headers: {
        [CURSOR_WORKER_WORKSPACE_HEADER]: '/tmp',
        [CURSOR_WORKER_PLAYBOOK_PIN_HEADER]: PIN_VALUE,
      },
    });
  });

  it('muse accepts a pin and carries it in the session MCP entry (NOT-671, admission NOT-735)', () => {
    const adapter = createMuseAdapter({ readFile: () => null });
    expect(
      adapter.planStart({ cwd: '/tmp', prompt: 'hi', tools: 'readonly', playbookPin: PIN }),
    ).toEqual({ ok: true, trustOverride: false });
    expect(adapter.planStart({ cwd: '/tmp', prompt: 'hi', tools: 'readonly' }).ok).toBe(true);
    expect(buildMuseSessionMcpEntry({ workspaceRoot: '/tmp', playbookPin: PIN })).toEqual({
      transport: 'streamableHttp',
      url: 'http://127.0.0.1:1110/mcp',
      headers: {
        [MUSE_WORKER_WORKSPACE_HEADER]: '/tmp',
        [MUSE_WORKER_PLAYBOOK_PIN_HEADER]: PIN_VALUE,
      },
    });
  });
});

describe('launch deck carriage for runs started from an MCP session', () => {
  const DECK_ID = '6f1c2d3e-4a5b-4c6d-8e7f-90a1b2c3d4e5';

  it('header names match the shared contract', () => {
    expect(CODEX_LAUNCH_DECK_HEADER).toBe('x-agent-deck-deck-id');
    expect(CLAUDE_LAUNCH_DECK_HEADER).toBe('x-agent-deck-deck-id');
    expect(CURSOR_WORKER_LAUNCH_DECK_HEADER).toBe('x-agent-deck-deck-id');
    expect(CURSOR_WORKER_WORKSPACE_HEADER).toBe('x-agent-deck-workspace');
    expect(CURSOR_WORKER_PLAYBOOK_PIN_HEADER).toBe('x-agent-deck-playbook-pin');
    expect(MUSE_WORKER_LAUNCH_DECK_HEADER).toBe('x-agent-deck-deck-id');
    expect(MUSE_WORKER_WORKSPACE_HEADER).toBe('x-agent-deck-workspace');
    expect(MUSE_WORKER_PLAYBOOK_PIN_HEADER).toBe('x-agent-deck-playbook-pin');
  });

  it('codex adds the -c override with the deck header, with or without a pin', () => {
    const deckOnly = buildCodexArgv({
      prompt: 'hi',
      tools: 'readonly',
      insideGitRepo: true,
      launchDeckId: DECK_ID,
      workspaceRoot: '/work',
    });
    const override = deckOnly[deckOnly.indexOf('-c') + 1];
    expect(override).toContain(`"x-agent-deck-deck-id"="${DECK_ID}"`);
    expect(override).toContain('"x-agent-deck-workspace"="/work"');
    expect(override).not.toContain('x-agent-deck-playbook-pin');

    const both = buildCodexArgv({
      prompt: 'hi',
      tools: 'readonly',
      insideGitRepo: true,
      playbookPin: PIN,
      launchDeckId: DECK_ID,
      workspaceRoot: '/work',
    });
    // One MCP table carrying both headers, plus the approval policy (NOT-672).
    expect(both.filter((arg) => arg === '-c')).toHaveLength(2);
    expect(both[both.indexOf('-c') + 1]).toContain(PIN_VALUE);
    expect(both[both.indexOf('-c') + 1]).toContain(DECK_ID);
  });

  it('codex start passes the deck override for the run cwd', async () => {
    const calls: string[][] = [];
    const adapter = createCodexAdapter({
      spawn: (_bin, argv) => {
        calls.push(argv);
        return { stdout: emptyLines(), wait: async () => ({ code: 0, stderrTail: '' }) };
      },
      isGitRepo: () => true,
    });
    await drain(adapter.start({ cwd: '/work', prompt: 'hi', tools: 'readonly', launchDeckId: DECK_ID }));
    expect(calls).toHaveLength(1);
    expect(calls[0][calls[0].indexOf('-c') + 1]).toContain(DECK_ID);
  });

  it('claude builds an inline server with the deck header', () => {
    const server = buildClaudeRunMcpServer({ cwd: '/work', launchDeckId: DECK_ID }, {});
    expect(server.headers).toEqual({
      [CLAUDE_PIN_WORKSPACE_HEADER]: '/work',
      [CLAUDE_LAUNCH_DECK_HEADER]: DECK_ID,
    });
  });

  it('codex resume carries the deck-only override after exec resume', () => {
    const resume = buildCodexArgv({
      prompt: 'hi',
      tools: 'readonly',
      insideGitRepo: true,
      resumeId: '0199a213-81c0-7800-8aa1-bbab2a035a53',
      launchDeckId: DECK_ID,
      workspaceRoot: '/work',
    });
    expect(resume.slice(0, 3)).toEqual(['exec', 'resume', '-c']);
    expect(resume[3]).toContain(`"x-agent-deck-deck-id"="${DECK_ID}"`);
    expect(resume.indexOf('-c')).toBeLessThan(resume.indexOf('--'));
  });

  it('cursor carries the launch deck in the worker MCP entry (NOT-671)', () => {
    const adapter = createCursorAdapter();
    expect(
      adapter.planStart({
        cwd: '/work',
        prompt: 'hi',
        tools: 'readonly',
        launchDeckId: DECK_ID,
      }),
    ).toEqual({ ok: true, trustOverride: true });
    expect(
      buildCursorWorkerMcpEntry({ workspaceRoot: '/work', launchDeckId: DECK_ID }),
    ).toEqual({
      url: 'http://127.0.0.1:1110/mcp',
      headers: {
        [CURSOR_WORKER_WORKSPACE_HEADER]: '/work',
        [CURSOR_WORKER_LAUNCH_DECK_HEADER]: DECK_ID,
      },
    });
  });

  it('muse carries the launch deck in the session MCP entry (NOT-671, admission NOT-735)', () => {
    const muse = createMuseAdapter({ readFile: () => null });
    expect(
      muse.planStart({
        cwd: '/work',
        prompt: 'hi',
        tools: 'readonly',
        launchDeckId: DECK_ID,
      }),
    ).toEqual({ ok: true, trustOverride: false });
    expect(buildMuseSessionMcpEntry({ workspaceRoot: '/work', launchDeckId: DECK_ID })).toEqual({
      transport: 'streamableHttp',
      url: 'http://127.0.0.1:1110/mcp',
      headers: {
        [MUSE_WORKER_WORKSPACE_HEADER]: '/work',
        [MUSE_WORKER_LAUNCH_DECK_HEADER]: DECK_ID,
      },
    });
  });
});
