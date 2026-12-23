import { z } from 'zod';

/** Owner decision on one pending credential-run request (dashboard-only). */
export const CredentialRunResolveBodySchema = z
  .object({
    runtimeSessionId: z.string().min(1),
    decision: z.enum(['approve', 'decline']),
    /** The client's permission prompt was the human approval. */
    approvedVia: z.enum(['client']).optional(),
  })
  .strict();

export type CredentialRunResolveBody = z.infer<typeof CredentialRunResolveBodySchema>;
