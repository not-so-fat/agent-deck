/**
 * `@agent-deck/backend/agent-run` — retained run-record and worker-
 * env surface (NOT-1313).
 *
 * Deck forwarding and local worker execution are retired: there is no
 * run service factory, no client spawn adapter, no worker-memory
 * wrapper, no wake dispatcher, and no Runner forwarding transport here.
 * What remains serves the retained boundaries only — legacy run-record
 * reads (`records`), playbook pin vocabulary (`adapter`), and the
 * daemon-secret env scrubber (`worker-env`). Node built-ins only:
 * importing it never loads the store, HTTP server, or vault.
 *
 * NOT-1393: run-bound worker tool profiles are retired with per-run
 * grants — there is no `readonly`/`edit` profile surface left to export.
 */
export * from './adapter';
export * from './records';
export * from './worker-env';
