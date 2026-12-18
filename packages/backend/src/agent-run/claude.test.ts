/**
 * NOT-748: Bash stays available across the whole Claude worker session.
 *
 * The SDK answers `canUseTool` over the CLI's stdin. With a single-string
 * prompt it closed stdin once it considered the first turn over, so every
 * permission request on a turn woken later by background work failed
 * ("Stream closed") and was recorded as `worker profile "edit" denied Bash`.
 * The fake SDK below models exactly that boundary: a tool call is decided by
 * `options.canUseTool` only while the streaming input is still open;
 * otherwise it becomes a `permission_denials` entry, as on the real host.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AdapterStartArgs, NormalizedEvent, RunToolsProfile } from './adapter';
import {
  CLAUDE_WORKER_INPUT_SETTLE_MS,
  CLAUDE_WORKER_SESSION_STATE_ENV,
  buildClaudeWorkerMcpServers,
  claudeQueryPromptText,
  createClaudeAdapter,
  createClaudeWorkerInput,
  type RunQueryFn,
  type RunQueryMessage,
  type RunQueryOptions,
  type RunQueryUserMessage,
} from './claude';
import { claudeAllowedToolsForProfile, claudeSettingsForProfile } from './claude-policy';
import { parseWorkerExtraMcpServers } from './worker-extra-mcp-servers';

const CWD = '/tmp/not-748-work';
const HOME = '/tmp/not-748-home';
const TMP = '/tmp/not-748-tmp';
const SESSION = 'ses_748';

type ToolCall = { command: string };
/** One model turn: its Bash calls and the background-task level at its end. */
type Turn = { bash: ToolCall[]; liveTasksAfter: Array<{ task_id: string; ambient?: boolean }> };

type Decision = { command: string; behavior: 'allow' | 'deny' | 'stream-closed'; message?: string };

/**
 * A fake SDK session: runs `turns` in order. A turn after the first only
 * starts when background work was live at the previous result (the wake),
 * with the CLI's observed wake sequence: `task_notification`, the empty
 * task snapshot, the follow-up `init` and `session_state_changed: running`,
 * then (after `wakeStartupMs` of model startup) the turn's output. After the
 * last turn it waits for the input to end (the CLI exits on stdin EOF) and
 * records whether that ever happened.
 */
function fakeSdk(turns: Turn[], opts: { wakeStartupMs?: number } = {}) {
  const decisions: Decision[] = [];
  const seen: { prompt?: string; options?: RunQueryOptions; inputMessages: RunQueryUserMessage[] } = {
    inputMessages: [],
  };
  let inputEnded = false;
  const query: RunQueryFn = ({ prompt, options }) => {
    seen.options = options;
    seen.prompt = claudeQueryPromptText(prompt);
    const inputDone = (async () => {
      for await (const message of prompt) {
        seen.inputMessages.push(message);
      }
      inputEnded = true;
    })();
    return (async function* (): AsyncGenerator<RunQueryMessage> {
      // Let the first input message flow (the SDK writes it before reading).
      await Promise.resolve();
      yield { type: 'system', subtype: 'init', session_id: SESSION };
      yield { type: 'system', subtype: 'session_state_changed', state: 'running', session_id: SESSION };
      for (const [index, turn] of turns.entries()) {
        if (index > 0) {
          // The wake: the background task finished, then its notification
          // starts the next turn.
          yield { type: 'system', subtype: 'task_notification', session_id: SESSION };
          yield { type: 'system', subtype: 'background_tasks_changed', tasks: [], session_id: SESSION };
          yield { type: 'system', subtype: 'init', session_id: SESSION };
          yield { type: 'system', subtype: 'session_state_changed', state: 'running', session_id: SESSION };
          // Model startup before any assistant output.
          await new Promise((resolve) => setTimeout(resolve, opts.wakeStartupMs ?? 1));
        }
        const denials: Array<{ tool_name: string; tool_use_id: string; tool_input: unknown }> = [];
        for (const [callIndex, call] of turn.bash.entries()) {
          const id = `tu_${index}_${callIndex}`;
          yield {
            type: 'assistant',
            session_id: SESSION,
            message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: call.command } }] },
          };
          if (inputEnded) {
            // Real SDK: "Tool permission request failed: AbortError: Stream closed".
            decisions.push({ command: call.command, behavior: 'stream-closed' });
            denials.push({ tool_name: 'Bash', tool_use_id: id, tool_input: { command: call.command } });
            continue;
          }
          const verdict = await options.canUseTool!('Bash', { command: call.command });
          decisions.push({
            command: call.command,
            behavior: verdict.behavior,
            ...(verdict.behavior === 'deny' ? { message: verdict.message } : {}),
          });
          if (verdict.behavior === 'deny') {
            denials.push({ tool_name: 'Bash', tool_use_id: id, tool_input: { command: call.command } });
          }
        }
        if (turn.liveTasksAfter.length > 0) {
          yield {
            type: 'system',
            subtype: 'background_tasks_changed',
            tasks: turn.liveTasksAfter,
            session_id: SESSION,
          };
        }
        yield {
          type: 'result',
          subtype: 'success',
          session_id: SESSION,
          result: `turn ${index}`,
          permission_denials: denials,
        };
        yield { type: 'system', subtype: 'session_state_changed', state: 'idle', session_id: SESSION };
        // Let the adapter observe the result before the next wake.
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      // The CLI exits once stdin reaches EOF.
      await inputDone;
    })();
  };
  return { query, decisions, seen, inputEnded: () => inputEnded };
}

async function drain(stream: AsyncIterable<NormalizedEvent>): Promise<NormalizedEvent[]> {
  const events: NormalizedEvent[] = [];
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}

function startArgs(tools: RunToolsProfile, extra: Partial<AdapterStartArgs> = {}): AdapterStartArgs {
  return { cwd: CWD, prompt: 'brief', tools, ...extra };
}

/** Repeated benign Bash, a background watcher, then more Bash on the wake turn. */
const WATCHER_SESSION: Turn[] = [
  { bash: [{ command: 'pwd' }, { command: 'pwd' }], liveTasksAfter: [{ task_id: 'bg_watch' }] },
  { bash: [{ command: 'pwd' }, { command: 'git status' }, { command: 'pwd' }], liveTasksAfter: [] },
];

describe('claude worker keeps Bash available across background wakes (NOT-748)', () => {
  it('fresh edit run: repeated Bash is allowed before and after a background wake, no denials', async () => {
    const sdk = fakeSdk(WATCHER_SESSION);
    const adapter = createClaudeAdapter({ query: sdk.query, homeDir: HOME, tmpDir: TMP });

    const events = await drain(adapter.start(startArgs('edit')));

    expect(sdk.decisions.map((d) => [d.command, d.behavior])).toEqual([
      ['pwd', 'allow'],
      ['pwd', 'allow'],
      ['pwd', 'allow'],
      ['git status', 'allow'],
      ['pwd', 'allow'],
    ]);
    expect(events.filter((e) => e.kind === 'denial')).toEqual([]);
    // Both results surfaced while the stream was alive, then it ended.
    expect(events.filter((e) => e.kind === 'result')).toHaveLength(2);
    expect(sdk.inputEnded()).toBe(true);
    // Streaming input carried exactly the brief.
    expect(sdk.seen.prompt).toBe('brief');
    // Same wire shape as the SDK's own string-prompt path (`session_id: ""`).
    expect(sdk.seen.inputMessages).toEqual([
      { type: 'user', session_id: '', message: { role: 'user', content: 'brief' }, parent_tool_use_id: null },
    ]);
    // Session-state forwarding is enabled so turn starts are authoritative.
    expect(sdk.seen.options?.env).toMatchObject(CLAUDE_WORKER_SESSION_STATE_ENV);
  });

  it('an ambient live-update watcher keeps Bash allowed on the turn it wakes', async () => {
    const sdk = fakeSdk([
      { bash: [{ command: 'pwd' }], liveTasksAfter: [{ task_id: 'watch', ambient: true }] },
      { bash: [{ command: 'pwd' }], liveTasksAfter: [] },
    ]);
    const adapter = createClaudeAdapter({ query: sdk.query, homeDir: HOME, tmpDir: TMP });

    const events = await drain(adapter.start(startArgs('edit')));

    expect(sdk.decisions.map((d) => [d.command, d.behavior])).toEqual([
      ['pwd', 'allow'],
      ['pwd', 'allow'],
    ]);
    expect(events.filter((e) => e.kind === 'denial')).toEqual([]);
    expect(sdk.inputEnded()).toBe(true);
  });

  it('a wake turn whose model startup outlasts the settle window still reaches canUseTool', async () => {
    vi.useFakeTimers();
    try {
      const sdk = fakeSdk(WATCHER_SESSION, { wakeStartupMs: CLAUDE_WORKER_INPUT_SETTLE_MS * 3 });
      const adapter = createClaudeAdapter({ query: sdk.query, homeDir: HOME, tmpDir: TMP });

      const done = drain(adapter.start(startArgs('edit')));
      await vi.runAllTimersAsync();
      const events = await done;

      expect(sdk.decisions.map((d) => [d.command, d.behavior])).toEqual([
        ['pwd', 'allow'],
        ['pwd', 'allow'],
        ['pwd', 'allow'],
        ['git status', 'allow'],
        ['pwd', 'allow'],
      ]);
      expect(events.filter((e) => e.kind === 'denial')).toEqual([]);
      expect(sdk.inputEnded()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('resumed edit run: re-applies the edit profile and keeps Bash allowed after the wake', async () => {
    const sdk = fakeSdk(WATCHER_SESSION);
    const adapter = createClaudeAdapter({ query: sdk.query, homeDir: HOME, tmpDir: TMP });
    const args = startArgs('edit', {
      resumeId: 'ses_prev',
      resumedFrom: { runId: 'run-prev', sessionId: 'ses_prev', tools: 'edit' },
    });
    expect(adapter.planStart?.(args)).toMatchObject({ ok: true });

    const events = await drain(adapter.start(args));

    expect(events[0]).toMatchObject({ kind: 'notice', sessionId: 'ses_prev' });
    const options = sdk.seen.options!;
    expect(options.resume).toBe('ses_prev');
    expect(options.allowedTools).toEqual([...claudeAllowedToolsForProfile('edit')]);
    expect(options.settings).toEqual(claudeSettingsForProfile('edit', { homeDir: HOME, tmpDir: TMP }));
    expect(sdk.decisions.every((d) => d.behavior === 'allow')).toBe(true);
    expect(sdk.decisions).toHaveLength(5);
    expect(events.filter((e) => e.kind === 'denial')).toEqual([]);
    expect(sdk.inputEnded()).toBe(true);
  });

  it('readonly negative control: policy still denies writes on the wake turn, benign Bash still runs', async () => {
    const sdk = fakeSdk([
      { bash: [{ command: 'pwd' }], liveTasksAfter: [{ task_id: 'bg_watch' }] },
      { bash: [{ command: 'pwd' }, { command: 'touch /tmp/not-748-work/x' }], liveTasksAfter: [] },
    ]);
    const adapter = createClaudeAdapter({ query: sdk.query, homeDir: HOME, tmpDir: TMP });

    const events = await drain(adapter.start(startArgs('readonly')));

    expect(sdk.decisions.map((d) => [d.command, d.behavior])).toEqual([
      ['pwd', 'allow'],
      ['pwd', 'allow'],
      ['touch /tmp/not-748-work/x', 'deny'],
    ]);
    // The denial is the policy's own verdict (canUseTool answered), not a
    // closed-stream failure.
    expect(sdk.decisions.some((d) => d.behavior === 'stream-closed')).toBe(false);
    const denials = events.filter((e) => e.kind === 'denial');
    expect(denials).toHaveLength(1);
    expect(denials[0]).toMatchObject({ kind: 'denial', denialKind: 'shell', target: 'touch /tmp/not-748-work/x' });
  });

  it('an ordinary idle turn (no background work) ends the input at its result', async () => {
    const sdk = fakeSdk([{ bash: [{ command: 'pwd' }], liveTasksAfter: [] }]);
    const adapter = createClaudeAdapter({ query: sdk.query, homeDir: HOME, tmpDir: TMP });

    const events = await drain(adapter.start(startArgs('edit')));

    expect(events.map((e) => e.kind)).toEqual(['tool', 'result']);
    expect(sdk.inputEnded()).toBe(true);
  });

  it('cancel ends the input even while background work is live', async () => {
    const controller = new AbortController();
    let input: AsyncIterable<RunQueryUserMessage> | undefined;
    const adapter = createClaudeAdapter({
      homeDir: HOME,
      tmpDir: TMP,
      query: ({ prompt }) => {
        input = prompt;
        return (async function* (): AsyncGenerator<RunQueryMessage> {
          yield { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 't' }] };
          yield { type: 'result', subtype: 'success', session_id: SESSION, result: 'waiting' };
          controller.abort();
          const seen: RunQueryUserMessage[] = [];
          for await (const message of input!) {
            seen.push(message);
          }
          yield { type: 'result', subtype: 'success', session_id: SESSION, result: `input ${seen.length}` };
        })();
      },
    });

    const events = await drain(
      adapter.start(startArgs('edit', { control: { signal: controller.signal, onProcessGroup: () => {} } })),
    );
    expect(events.at(-1)).toMatchObject({ kind: 'result', result: 'input 1' });
  });
});

describe('createClaudeWorkerInput shutdown condition (NOT-748)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const tasksChanged = (tasks: Array<{ task_id: string; ambient?: boolean }>): RunQueryMessage => ({
    type: 'system',
    subtype: 'background_tasks_changed',
    tasks,
  });
  const result: RunQueryMessage = { type: 'result', subtype: 'success' };
  const state = (value: 'idle' | 'running' | 'requires_action'): RunQueryMessage => ({
    type: 'system',
    subtype: 'session_state_changed',
    state: value,
  });
  const init: RunQueryMessage = { type: 'system', subtype: 'init' };
  const taskNotification: RunQueryMessage = { type: 'system', subtype: 'task_notification' };
  const assistant: RunQueryMessage = { type: 'assistant', message: { content: [] } };

  it('a result while background work is live keeps the stream alive; the wake turn result closes it', () => {
    const input = createClaudeWorkerInput('brief');
    input.observe(tasksChanged([{ task_id: 'bg' }]));
    input.observe(result);
    expect(input.closed).toBe(false);
    input.observe(tasksChanged([]));
    input.observe(assistant);
    expect(input.closed).toBe(false);
    input.observe(result);
    expect(input.closed).toBe(true);
  });

  it('ambient tasks are part of the live snapshot and hold the session open', () => {
    const input = createClaudeWorkerInput('brief');
    input.observe(tasksChanged([{ task_id: 'watch', ambient: true }]));
    input.observe(result);
    expect(input.closed).toBe(false);
    input.observe(tasksChanged([]));
    input.observe(assistant);
    input.observe(result);
    expect(input.closed).toBe(true);
  });

  it('closes after the settle window when the last task ends with no wake turn', () => {
    vi.useFakeTimers();
    const input = createClaudeWorkerInput('brief');
    input.observe(tasksChanged([{ task_id: 'bg' }]));
    input.observe(result);
    input.observe(tasksChanged([]));
    vi.advanceTimersByTime(CLAUDE_WORKER_INPUT_SETTLE_MS - 1);
    expect(input.closed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(input.closed).toBe(true);
  });

  it('a wake turn starting inside the settle window cancels it', () => {
    vi.useFakeTimers();
    const input = createClaudeWorkerInput('brief');
    input.observe(tasksChanged([{ task_id: 'bg' }]));
    input.observe(result);
    input.observe(tasksChanged([]));
    input.observe(assistant);
    vi.advanceTimersByTime(CLAUDE_WORKER_INPUT_SETTLE_MS * 2);
    expect(input.closed).toBe(false);
    input.observe(result);
    expect(input.closed).toBe(true);
  });

  it.each([
    ['session_state running', [state('running')]],
    ['session_state requires_action', [state('requires_action')]],
    ['the follow-up init', [init]],
  ] as const)('delayed wake-turn startup: %s cancels the settle window before any model output', (_name, start) => {
    vi.useFakeTimers();
    const input = createClaudeWorkerInput('brief');
    input.observe(tasksChanged([{ task_id: 'bg' }]));
    input.observe(result);
    input.observe(state('idle'));
    // Observed CLI wake sequence: notification, empty snapshot, turn start.
    input.observe(taskNotification);
    input.observe(tasksChanged([]));
    for (const message of start) {
      input.observe(message);
    }
    // Model startup takes far longer than the settle window.
    vi.advanceTimersByTime(CLAUDE_WORKER_INPUT_SETTLE_MS * 3);
    expect(input.closed).toBe(false);
    input.observe(assistant);
    input.observe(result);
    expect(input.closed).toBe(true);
  });

  it('silent completion: the last task ends, the session goes idle, no turn starts -> settle closes', () => {
    vi.useFakeTimers();
    const input = createClaudeWorkerInput('brief');
    input.observe(tasksChanged([{ task_id: 'bg' }]));
    input.observe(result);
    input.observe(state('idle'));
    input.observe(tasksChanged([]));
    vi.advanceTimersByTime(CLAUDE_WORKER_INPUT_SETTLE_MS - 1);
    expect(input.closed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(input.closed).toBe(true);
  });

  it('a wake turn that ends idle with no live task arms the settle window again', () => {
    vi.useFakeTimers();
    const input = createClaudeWorkerInput('brief');
    input.observe(tasksChanged([{ task_id: 'bg' }]));
    input.observe(result);
    input.observe(tasksChanged([]));
    input.observe(state('running'));
    vi.advanceTimersByTime(CLAUDE_WORKER_INPUT_SETTLE_MS * 2);
    expect(input.closed).toBe(false);
    // The turn went idle without a result frame reaching us.
    input.observe(state('idle'));
    vi.advanceTimersByTime(CLAUDE_WORKER_INPUT_SETTLE_MS);
    expect(input.closed).toBe(true);
  });

  it('tasks ending mid-turn do not close the input before that turn result', () => {
    vi.useFakeTimers();
    const input = createClaudeWorkerInput('brief');
    input.observe(tasksChanged([{ task_id: 'bg' }]));
    input.observe(tasksChanged([]));
    vi.advanceTimersByTime(CLAUDE_WORKER_INPUT_SETTLE_MS * 2);
    expect(input.closed).toBe(false);
    input.observe(result);
    expect(input.closed).toBe(true);
  });
});

describe('contained Claude worker OOM classification (NOT-837)', () => {
  it('reads the launcher summary that arrives after the SDK reports the exit', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-fake-systemd-run-'));
    try {
      // The launcher exits at once; a descendant still holding stderr writes
      // systemd's OOM summary afterwards, so `exit` precedes that chunk.
      fs.writeFileSync(
        path.join(bin, 'systemd-run'),
        '#!/bin/sh\n(sleep 0.3; echo "Finished with result: oom-kill" >&2) &\nexit 1\n',
        { mode: 0o755 },
      );
      const query = ((input: { options: Record<string, unknown> }) => {
        const spawnHook = input.options.spawnClaudeCodeProcess as (options: {
          command: string;
          args: string[];
          env: Record<string, string | undefined>;
          signal: AbortSignal;
        }) => import('node:child_process').ChildProcess;
        // eslint-disable-next-line require-yield -- the fake SDK only fails
        return (async function* () {
          const child = spawnHook({
            command: 'claude',
            args: [],
            env: { PATH: `${bin}:${process.env.PATH ?? ''}` },
            signal: new AbortController().signal,
          });
          await new Promise((resolve) => child.once('exit', resolve));
          // The SDK rejects on exit, before the late stderr chunk lands.
          throw new Error('Claude Code process exited with code 1');
        })();
      }) as unknown as Parameters<typeof createClaudeAdapter>[0] extends infer D
        ? D extends { query?: infer Q }
          ? Q
          : never
        : never;
      const adapter = createClaudeAdapter({ query, homeDir: HOME, tmpDir: TMP });
      await expect(
        drain(
          adapter.start(
            startArgs('readonly', {
              workerMemory: {
                unit: 'agent-deck-worker-run-claude-oom.service',
                limits: { high: '64M', max: '96M' },
              },
            }),
          ),
        ),
      ).rejects.toThrow('Worker memory limit exceeded');
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });
});

describe('claude worker extra MCP servers (NOT-1192)', () => {
  const PROBE_LOAD = parseWorkerExtraMcpServers(
    JSON.stringify({
      servers: {
        probe: {
          command: 'probe-mcp',
          args: ['--serve'],
          tools: { readonly: ['allowed_ro'], edit: ['allowed_ro', 'allowed_edit'] },
        },
      },
    }),
  );

  it('built mcpServers includes the fixture probe beside agent-deck (agent-deck only without extras)', () => {
    const withExtras = buildClaudeWorkerMcpServers({ cwd: CWD }, PROBE_LOAD);
    expect(Object.keys(withExtras).sort()).toEqual(['agent-deck', 'probe']);
    expect(withExtras['agent-deck']).toMatchObject({ type: 'http' });
    expect(withExtras.probe).toEqual({ type: 'stdio', command: 'probe-mcp', args: ['--serve'] });

    const withoutExtras = buildClaudeWorkerMcpServers({ cwd: CWD });
    expect(Object.keys(withoutExtras)).toEqual(['agent-deck']);
    expect(withoutExtras['agent-deck']).toMatchObject({ type: 'http' });
  });

  it('start merges extras into SDK options, keeps strict isolation, and logs server names', async () => {
    const sdk = fakeSdk([{ bash: [], liveTasksAfter: [] }]);
    const adapter = createClaudeAdapter({
      query: sdk.query,
      homeDir: HOME,
      tmpDir: TMP,
      loadExtraMcpServers: () => PROBE_LOAD,
    });

    const events = await drain(adapter.start(startArgs('readonly')));

    expect(sdk.seen.options?.mcpServers?.probe).toEqual({
      type: 'stdio',
      command: 'probe-mcp',
      args: ['--serve'],
    });
    expect(sdk.seen.options?.mcpServers?.['agent-deck']).toMatchObject({ type: 'http' });
    expect(sdk.seen.options?.strictMcpConfig).toBe(true);
    expect(sdk.seen.options?.settingSources).toEqual([]);
    expect(sdk.seen.options?.allowedTools).toContain('mcp__probe__allowed_ro');
    expect(sdk.seen.options?.allowedTools).not.toContain('mcp__probe__allowed_edit');
    const notices = events.filter((e) => e.kind === 'notice').map((e) => (e as { message: string }).message);
    expect(notices).toContain('Worker extra MCP servers attached: probe');
  });

  it('start without extras connects agent-deck only and emits no attach notice', async () => {
    const sdk = fakeSdk([{ bash: [], liveTasksAfter: [] }]);
    const adapter = createClaudeAdapter({ query: sdk.query, homeDir: HOME, tmpDir: TMP });

    const events = await drain(adapter.start(startArgs('readonly')));

    expect(Object.keys(sdk.seen.options?.mcpServers ?? {})).toEqual(['agent-deck']);
    expect(sdk.seen.options?.allowedTools).not.toContain('mcp__probe__allowed_ro');
    const notices = events.filter((e) => e.kind === 'notice').map((e) => (e as { message: string }).message);
    expect(notices.join('\n')).not.toContain('extra MCP servers attached');
  });

  it('start with an invalid owner file warns once and connects agent-deck only', async () => {
    const sdk = fakeSdk([{ bash: [], liveTasksAfter: [] }]);
    const adapter = createClaudeAdapter({
      query: sdk.query,
      homeDir: HOME,
      tmpDir: TMP,
      loadExtraMcpServers: () => parseWorkerExtraMcpServers('{broken'),
    });

    const events = await drain(adapter.start(startArgs('readonly')));

    expect(Object.keys(sdk.seen.options?.mcpServers ?? {})).toEqual(['agent-deck']);
    const notices = events.filter((e) => e.kind === 'notice').map((e) => (e as { message: string }).message);
    expect(notices.some((message) => message.includes('agent-deck only'))).toBe(true);
    expect(notices.join('\n')).not.toContain('extra MCP servers attached');
  });
});
