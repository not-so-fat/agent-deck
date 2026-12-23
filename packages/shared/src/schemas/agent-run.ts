import { z } from 'zod';

// Compatibility for legacy route authorization and retired endpoint responses.
export const AgentRunIdSchema = z.string().regex(/^run-\d{8}T\d{6}-[0-9a-f]{6}$/);
export type AgentRunErrorCode = 'RUN_NOT_FOUND';

export type AgentRunErrorBody = {
  success: false;
  error: string;
  error_code: AgentRunErrorCode;
};

export function agentRunError(code: AgentRunErrorCode, message: string): AgentRunErrorBody {
  return { success: false, error: message, error_code: code };
}
