/**
 * NOT-767: optional worker model on `start_run` — syntax and per-client rules.
 */
import type { RunClient } from './adapter';

/** Must match `AgentRunModelSchema` in `@agent-deck/shared` (agent-run has no shared import). */
const MODEL_ID_RE =
  /^[a-zA-Z0-9](?:[a-zA-Z0-9._+-]*(?:\[[a-zA-Z0-9_=,.\-+]*\])?)?$/;
const MODEL_ID_MAX = 200;

function parseModelSyntax(
  client: RunClient,
  value: string,
): { ok: true; model: string } | { ok: false; message: string } {
  if (value.length < 1 || value.length > MODEL_ID_MAX) {
    return {
      ok: false,
      message:
        `Model for ${client} runs must be 1-${MODEL_ID_MAX} characters. ` +
        'Omit model to use the client default.',
    };
  }
  if (!MODEL_ID_RE.test(value)) {
    return {
      ok: false,
      message:
        `Model ${JSON.stringify(value)} is not a safe identifier for ${client} runs ` +
        '(letters, digits, . _ + -, optional [...] parameters).',
    };
  }
  return { ok: true, model: value };
}

export type WorkerModelValidation =
  | { ok: true; model?: string }
  | { ok: false; message: string };

/** Clients whose resume path cannot apply a new model override (NOT-767). */
export const RUN_MODEL_RESUME_REJECTS_OVERRIDE: Readonly<Record<RunClient, boolean>> = {
  claude: false,
  codex: true,
  cursor: true,
  muse: false,
};

/**
 * Per-client allowlist. Values must pass {@link AgentRunModelSchema} first.
 * Keep in sync with what each host CLI/SDK documents for non-interactive runs.
 */
const ALLOWED: Readonly<Record<RunClient, readonly string[]>> = {
  claude: [
    'claude-fable-5-2',
    'claude-fable-5-2-low',
    'claude-fable-5-2-medium',
    'claude-fable-5-2-high',
    'claude-fable-5-2-xhigh',
    'claude-fable-5-2-max',
    'claude-opus-5-5',
    'claude-opus-5-5-low',
    'claude-opus-5-5-medium',
    'claude-opus-5-5-high',
    'claude-opus-5-5-xhigh',
    'claude-opus-5-5-max',
    'claude-sonnet-5-5',
    'claude-sonnet-5-5-low',
    'claude-sonnet-5-5-medium',
    'claude-sonnet-5-5-high',
    'claude-sonnet-5-5-xhigh',
    'claude-haiku-5-5',
    'claude-haiku-5-5-low',
    'claude-haiku-5-5-medium',
    'claude-haiku-5-5-high',
  ],
  codex: [
    'gpt-6.2-astra',
    'gpt-6.2-astra-low',
    'gpt-6.2-astra-medium',
    'gpt-6.2-astra-high',
    'gpt-6.2-astra-xhigh',
    'gpt-6.2-astra-max',
    'gpt-6.2-sol',
    'gpt-6.2-sol-low',
    'gpt-6.2-sol-medium',
    'gpt-6.2-sol-high',
    'gpt-6.2-sol-xhigh',
    'gpt-6.2-sol-max',
    'gpt-5.6-sol',
    'gpt-5.6-sol-none',
    'gpt-5.6-sol-low',
    'gpt-5.6-sol-medium',
    'gpt-5.6-sol-high',
    'gpt-5.6-sol-xhigh',
    'gpt-5.6-sol-max',
  ],
  cursor: [
    'composer-2.5',
    'composer-2.5-fast',
    'claude-opus-5-5',
    'claude-opus-5-5-low',
    'claude-opus-5-5-medium',
    'claude-opus-5-5-high',
    'claude-opus-5-5-xhigh',
    'claude-sonnet-5-5',
    'claude-sonnet-5-5-high',
    'gpt-6.2-sol-high',
    'gpt-6.2-astra-max',
    'claude-fable-5-2-high',
  ],
  muse: [
    'muse-wonder-1.0-minimal',
    'muse-wonder-1.0-low',
    'muse-wonder-1.0-medium',
    'muse-wonder-1.0-high',
    'muse-wonder-1.0-xhigh',
    'muse-wonder-1.0-max',
  ],
};

const ALLOWED_SET: Readonly<Record<RunClient, ReadonlySet<string>>> = {
  claude: new Set(ALLOWED.claude),
  codex: new Set(ALLOWED.codex),
  cursor: new Set(ALLOWED.cursor),
  muse: new Set(ALLOWED.muse),
};

export function allowedWorkerModels(client: RunClient): readonly string[] {
  return ALLOWED[client];
}

export function validateWorkerModelRequest(
  client: RunClient,
  input: { model?: string; resumeId?: string },
): WorkerModelValidation {
  if (input.model === undefined) {
    return { ok: true };
  }
  const parsed = parseModelSyntax(client, input.model);
  if (!parsed.ok) {
    return parsed;
  }
  const model = parsed.model;
  if (input.resumeId !== undefined && RUN_MODEL_RESUME_REJECTS_OVERRIDE[client]) {
    return {
      ok: false,
      message:
        `Cannot resume ${client} session ${input.resumeId} with model ${JSON.stringify(model)}: ` +
        `${client} resume keeps the session's original model. Start a new run without resumeSessionId to pick a model.`,
    };
  }
  if (!ALLOWED_SET[client].has(model)) {
    const examples = ALLOWED[client].slice(0, 4).join(', ');
    return {
      ok: false,
      message:
        `Model ${JSON.stringify(model)} is not supported for ${client} runs on this host. ` +
        `Try one of: ${examples}, … (see start_run tool description).`,
    };
  }
  return { ok: true, model };
}
