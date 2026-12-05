import { z } from 'zod';

/** Bound checked before launch (characters). */
export const AGENT_RUN_MODEL_MAX_CHARS = 200;

/**
 * Syntactically safe worker model identifiers: CLI aliases, provider model ids,
 * and Cursor-style bracket parameterization (`model[effort=high]`).
 */
export const AgentRunModelSchema = z
  .string()
  .min(1)
  .max(AGENT_RUN_MODEL_MAX_CHARS)
  .regex(
    /^[a-zA-Z0-9](?:[a-zA-Z0-9._+-]*(?:\[[a-zA-Z0-9_=,.\-+]*\])?)?$/,
    'model must be a safe identifier (letters, digits, . _ + -, optional [...] parameters)',
  );

export type AgentRunModel = z.infer<typeof AgentRunModelSchema>;

/**
 * Request-side model field: length bound only. Syntax and per-client rules are
 * enforced in the agent-run service so failures stay client-specific (NOT-767).
 */
export const AgentRunModelRequestSchema = z.string().max(AGENT_RUN_MODEL_MAX_CHARS).optional();

export type AgentRunModelRequest = z.infer<typeof AgentRunModelRequestSchema>;