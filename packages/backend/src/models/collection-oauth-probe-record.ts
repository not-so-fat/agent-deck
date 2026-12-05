export type CollectionOAuthProbeRecord = {
  serviceId: string;
  discoveryIdentity: string;
  oauthRequired: boolean | null;
  probedAt: string;
  expiresAt: string;
  nextRetryAt: string | null;
  failureCount: number;
};