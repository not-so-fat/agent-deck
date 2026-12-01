/** Runtime session id returned to MCP layer after launch-deck authentication. */
export const AGENT_DECK_SESSION_HEADER = 'x-agent-deck-session-id';

/**
 * NOT-703: standing deck-admin for loopback launch sessions. A launch MCP
 * session that presents the box's admin secret in this header is granted
 * standing `agent-admin` mode for its whole lifetime (no elevation request,
 * no dashboard approval, no lease expiry). Never sent by workers (run token)
 * or grant principals; the MCP server never forwards it for those.
 */
export const AGENT_DECK_STANDING_ADMIN_HEADER = 'x-agent-deck-standing-admin';

/** Dashboard session cookie name. */
export const AGENT_DECK_DASHBOARD_COOKIE = 'agent_deck_dashboard';

/** Normal MCP session inactivity lease (PRD C3). */
export const RUNTIME_SESSION_LEASE_MS = 24 * 60 * 60 * 1000;

/** Agent-admin inactivity lease (PRD C4). */
export const ADMIN_MODE_LEASE_MS = 30 * 60 * 1000;

/** Admin elevation challenge validity (PRD C4). */
export const ADMIN_CHALLENGE_TTL_MS = 5 * 60 * 1000;

/** Dashboard bootstrap nonce validity. */
export const DASHBOARD_NONCE_TTL_MS = 2 * 60 * 1000;

/** Dashboard session inactivity lease. Renewed by authenticated dashboard activity. */
export const DASHBOARD_SESSION_LEASE_MS = 24 * 60 * 60 * 1000;

/** Browser retention for the opaque dashboard cookie; server-side inactivity still controls authority. */
export const DASHBOARD_COOKIE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
