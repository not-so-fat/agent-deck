/**
 * NOT-1313: Deck forwarding and local worker execution are retired.
 *
 * Evidence for: the MCP inventory exposes no execution tools; legacy
 * agent-run endpoints answer retired/404 with no process launches, no
 * memory checks, and no pid/run files at startup or on call; and the
 * retained worker-grant boundary still retrieves a skill (playbook),
 * records feedback, and rejects a revoked token — all without run files.
 *
 * Fleet workers execute on Runner nodes (NOT-1312); Deck serves scoped
 * grants, skills, and feedback only. Owner dashboard access stays local.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AGENT_DECK_SESSION_HEADER } from '@agent-deck/shared';

import { AuditStore } from '../audit/store';
import { ClientGrantStore } from '../auth/client-grants';
import { listToolNamesForProfile } from '../mcp-tools/register';
import { DatabaseManager } from '../models/database';
import { PatchManager } from '../playbooks/patch-manager';
import { PlaybookManager } from '../playbooks/playbook-manager';
import { FileStoreWriter } from '../store/writer';
import { registerHttpPolicyHook } from '../trusted-session/policy-hook';
import { TrustedSessionStore } from '../trusted-session/store';
import { registerAgentRunRoutes } from './agent-runs';
import { registerPlaybookPatchRoutes } from './playbook-patches';
import { registerPlaybookRoutes } from './playbooks';

const SKILL_BODY = 'SKILL_BODY_retrieve_me_1313';
const FEEDBACK_EXCERPT = 'FEEDBACK_EXCERPT_record_me_1313';
const RUN_ID = 'run-20261013T000000-abcdef';

const tmpDirs: string[] = [];
const apps: Array<ReturnType<typeof Fastify>> = [];

afterEach(async () => {
  while (apps.length) {
    await apps.pop()?.close();
  }
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-retired-home-'));
  tmpDirs.push(dir);
  return dir;
}

/** Every file under `root`, as paths relative to it (empty when absent). */
function filesUnder(root: string): string[] {
  if (!fs.existsSync(root)) {
    return [];
  }
  const found: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      found.push(...filesUnder(full).map((nested) => path.join(entry.name, nested)));
    } else {
      found.push(entry.name);
    }
  }
  return found;
}

/**
 * A launch-counting stand-in for the retired run service. The retired
 * routes must never touch it: registration and calls stay launch-free.
 */
function fakeRunService() {
  return {
    homeDir: makeHome(),
    reconcile: vi.fn(() => []),
    reconcileRunnerRuns: vi.fn(async () => []),
    liveRunIds: vi.fn(() => []),
    shutdown: vi.fn(),
    launch: vi.fn(async () => {
      throw new Error('retired stub must never launch');
    }),
    validate: vi.fn(async () => ({ ok: true })),
    capabilities: vi.fn(async () => []),
    status: vi.fn(() => ({ found: false })),
    record: vi.fn(() => null),
    events: vi.fn(() => null),
    cancel: vi.fn(async () => ({ kind: 'already_terminal', state: 'ended' })),
  };
}

async function buildApp() {
  const home = makeHome();
  const db = new DatabaseManager(':memory:');
  const deck = await db.createDeck({ name: 'retired-runs-deck' });
  const playbook = await db.createPlaybook({
    id: 'pb_retired_skill',
    title: 'Retired skill',
    body: SKILL_BODY,
    triggers: ['retired skill'],
  });
  await db.addPlaybookToDeck({ deckId: deck.id, playbookId: playbook.id, position: 0 });
  // A second deck the issued grant is NOT scoped to: bearer feedback naming
  // its playbook (or creating onto it) must be rejected (NOT-1313 repair).
  const otherDeck = await db.createDeck({ name: 'other-deck' });
  const otherPlaybook = await db.createPlaybook({
    id: 'pb_other_deck_skill',
    title: 'Other deck skill',
    body: 'OTHER_DECK_BODY',
    triggers: ['other deck skill'],
  });
  await db.addPlaybookToDeck({ deckId: otherDeck.id, playbookId: otherPlaybook.id, position: 0 });

  const sessions = new TrustedSessionStore(db.getSqliteDatabase());
  const grants = new ClientGrantStore(db.getSqliteDatabase());
  const audit = new AuditStore(db.getSqliteDatabase());
  const playbookManager = new PlaybookManager(db, new FileStoreWriter());
  const patchManager = new PatchManager(db, playbookManager);
  const session = sessions.createRuntimeSession({ deckId: deck.id });
  const service = fakeRunService();

  const fastify = Fastify();
  fastify.decorate('db', db);
  fastify.decorate('trustedSessionStore', sessions);
  fastify.decorate('grantStore', grants);
  fastify.decorate('auditStore', audit);
  fastify.decorate('playbookManager', playbookManager);
  fastify.decorate('patchManager', patchManager);
  registerHttpPolicyHook(fastify);
  await fastify.register(registerPlaybookRoutes, { prefix: '/api/playbooks' });
  await fastify.register(registerPlaybookPatchRoutes, { prefix: '/api/playbook-patches' });
  // Legacy option kept so this fixture also loads against the pre-retirement
  // routes; the retired implementation ignores it.
  await fastify.register(registerAgentRunRoutes, {
    prefix: '/api',
    service: service as never,
  });
  await fastify.ready();
  apps.push(fastify);

  const grant = grants.issueGrant({ label: 'fleet-worker', defaultDeck: deck.id, runsEnabled: true });
  return { fastify, db, home, sessions, grants, deck, otherDeck, playbook, otherPlaybook, session, grant, service, patchManager };
}

type App = Awaited<ReturnType<typeof buildApp>>;

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function agentHeaders(app: App): Record<string, string> {
  return { [AGENT_DECK_SESSION_HEADER]: app.session.sessionId };
}

describe('agent-run retirement (NOT-1313)', () => {
  it('exposes no execution tools in any MCP profile, while skills stay', async () => {
    for (const profile of ['runtime', 'standard', 'legacy'] as const) {
      const names = listToolNamesForProfile(profile);
      expect(names, profile).not.toContain('start_run');
      expect(names, profile).not.toContain('get_run');
      expect(names, profile).not.toContain('cancel_run');
      expect(names, profile).not.toContain('run_with_credentials');
    }
    expect(listToolNamesForProfile('runtime')).toContain('get_playbook');
    expect(listToolNamesForProfile('runtime')).toContain('propose_playbook_patch');

    // The exported agent-run surface carries no execution stack either:
    // no run service factory, no client spawn adapters, no worker-memory
    // wrapper, no Runner forwarding transport (NOT-1313 repair). Record
    // readers and the env scrubber remain for the retained boundaries.
    const agentRun = (await import('../agent-run')) as Record<string, unknown>;
    for (const retired of [
      'createAgentRunService',
      'createClaudeAdapter',
      'createCodexAdapter',
      'createCursorAdapter',
      'createMuseAdapter',
      'verifyWorkerMemoryIsolation',
      'createRunnerExecutorFromEnv',
    ]) {
      expect(agentRun, retired).not.toHaveProperty(retired);
    }
    expect(agentRun.readRunMeta).toBeTypeOf('function');
    expect(agentRun.collectRunStatus).toBeTypeOf('function');
    expect(agentRun.workerEnv).toBeTypeOf('function');
  });

  it('retires every legacy execution endpoint with no launches and no run files', async () => {
    const app = await buildApp();
    // Registration alone (%startup%) launches nothing and writes no records.
    expect(app.service.launch).not.toHaveBeenCalled();
    expect(filesUnder(app.home)).toEqual([]);
    expect(filesUnder(app.service.homeDir)).toEqual([]);

    const runId = RUN_ID;
    const adminSecret = 'retired-drain-admin-secret-0123456789abcdef';
    vi.stubEnv('AGENT_DECK_ADMIN_SECRET', adminSecret);
    const calls: Array<{ method: string; url: string; headers?: Record<string, string>; payload?: unknown }> = [
      { method: 'POST', url: '/api/agent-runs', headers: bearer(app.grant.token), payload: { deckId: app.deck.id, client: 'codex', cwd: '/tmp', prompt: 'do not run this' } },
      { method: 'GET', url: '/api/agent-runs/capabilities', headers: bearer(app.grant.token) },
      { method: 'GET', url: `/api/agent-runs/${runId}`, headers: bearer(app.grant.token) },
      { method: 'GET', url: `/api/agent-runs/${runId}/events`, headers: bearer(app.grant.token) },
      { method: 'POST', url: `/api/agent-runs/${runId}/cancel`, headers: bearer(app.grant.token) },
      { method: 'GET', url: `/api/agent-runs/${runId}/changes`, headers: bearer(app.grant.token) },
      { method: 'POST', url: `/api/agent-runs/${runId}/finalize`, headers: bearer(app.grant.token), payload: {} },
      { method: 'GET', url: '/api/agent-run-drain', headers: bearer(adminSecret) },
      { method: 'POST', url: '/api/agent-run-drain', headers: bearer(adminSecret), payload: {} },
      { method: 'POST', url: '/api/agent-run-drain/release', headers: bearer(adminSecret), payload: {} },
      { method: 'POST', url: '/api/agent-run-wake-cleanup-eligibility', headers: bearer(adminSecret), payload: {} },
      { method: 'POST', url: '/api/trusted-session/agent-runs', headers: agentHeaders(app), payload: { client: 'codex', prompt: 'do not run this' } },
      { method: 'GET', url: `/api/trusted-session/agent-runs/${runId}`, headers: agentHeaders(app) },
      { method: 'POST', url: `/api/trusted-session/agent-runs/${runId}/cancel`, headers: agentHeaders(app) },
    ];

    for (const call of calls) {
      const response = await app.fastify.inject({
        method: call.method,
        url: call.url,
        headers: call.headers,
        ...(call.payload !== undefined ? { payload: call.payload as Record<string, unknown> } : {}),
      });
      expect(response.statusCode, `${call.method} ${call.url}`).toBe(404);
      expect(response.json(), `${call.method} ${call.url}`).toMatchObject({
        success: false,
        error_code: 'RUN_NOT_FOUND',
      });
      expect(response.body, `${call.method} ${call.url}`).not.toMatch(/"pid"|logPath|do not run this/);
    }

    vi.unstubAllEnvs();
    expect(app.service.launch).not.toHaveBeenCalled();
    expect(app.service.validate).not.toHaveBeenCalled();
    expect(filesUnder(app.home)).toEqual([]);
    expect(filesUnder(app.service.homeDir)).toEqual([]);
    expect(fs.existsSync(path.join(app.home, 'runs'))).toBe(false);
  });
});

describe('worker grant boundary after retirement (NOT-1313)', () => {
  it('retrieves a skill, records feedback, and rejects a revoked token without pid or run files', async () => {
    const app = await buildApp();

    // Skill retrieval with the issued fleet-worker grant bearer (the
    // retained worker boundary — no local runtime session involved).
    const skill = await app.fastify.inject({
      method: 'GET',
      url: `/api/playbooks/${app.playbook.id}`,
      headers: bearer(app.grant.token),
    });
    expect(skill.statusCode, skill.body).toBe(200);
    expect(skill.body).toContain(SKILL_BODY);

    // Feedback recorded over HTTP with the same grant bearer.
    const feedback = await app.fastify.inject({
      method: 'POST',
      url: '/api/playbook-patches',
      headers: bearer(app.grant.token),
      payload: {
        kind: 'signal_only',
        playbook_id: app.playbook.id,
        evidence: { failure_summary: 'skill missed a case', user_feedback_excerpt: FEEDBACK_EXCERPT },
        rationale: 'correction worth reviewing',
      },
    });
    expect(feedback.statusCode, feedback.body).toBe(201);
    expect(feedback.json()).toMatchObject({ success: true, data: { kind: 'signal_only' } });
    const signals = await app.db.listFeedbackSignals({ status: 'open' });
    expect(signals.map((signal) => signal.userFeedbackExcerpt)).toContain(FEEDBACK_EXCERPT);

    // Scoped-grant boundary (NOT-1313 repair): the same bearer may only
    // file feedback for playbooks on its bound deck, and may only create
    // playbooks onto that deck. Naming another deck's playbook — for
    // signal-only feedback or an update proposal — or targeting a create
    // at another deck is rejected and records nothing.
    const WRONG_DECK_EXCERPT = 'WRONG_DECK_EXCERPT_1313';
    const wrongDeckSignal = await app.fastify.inject({
      method: 'POST',
      url: '/api/playbook-patches',
      headers: bearer(app.grant.token),
      payload: {
        kind: 'signal_only',
        playbook_id: app.otherPlaybook.id,
        evidence: { failure_summary: 'cross-deck case', user_feedback_excerpt: WRONG_DECK_EXCERPT },
        rationale: 'must not land on another deck',
      },
    });
    expect(wrongDeckSignal.statusCode, wrongDeckSignal.body).toBe(403);
    expect(wrongDeckSignal.json()).toMatchObject({ success: false });

    const wrongDeckUpdate = await app.fastify.inject({
      method: 'POST',
      url: '/api/playbook-patches',
      headers: bearer(app.grant.token),
      payload: {
        kind: 'update',
        playbook_id: app.otherPlaybook.id,
        ops: [{ op: 'rewrite_body', text: '# cross-deck edit' }],
        evidence: { failure_summary: 'cross-deck case', user_feedback_excerpt: WRONG_DECK_EXCERPT },
        rationale: 'must not land on another deck',
      },
    });
    expect(wrongDeckUpdate.statusCode, wrongDeckUpdate.body).toBe(403);

    const wrongDeckCreate = await app.fastify.inject({
      method: 'POST',
      url: '/api/playbook-patches',
      headers: bearer(app.grant.token),
      payload: {
        kind: 'create',
        new_playbook: {
          title: 'Cross deck genesis',
          body: 'must not be created',
          triggers: ['cross deck genesis'],
          deck_id: app.otherDeck.id,
        },
        rationale: 'must not land on another deck',
      },
    });
    expect(wrongDeckCreate.statusCode, wrongDeckCreate.body).toBe(403);

    const signalsAfter = await app.db.listFeedbackSignals({ status: 'open' });
    expect(signalsAfter.map((signal) => signal.userFeedbackExcerpt)).not.toContain(WRONG_DECK_EXCERPT);

    // A revoked grant token is rejected before any skill read or feedback.
    const revoked = app.grants.issueGrant({ label: 'revoked-worker', defaultDeck: app.deck.id });
    app.grants.revokeGrant(revoked.grant.id);
    const denied = await app.fastify.inject({
      method: 'GET',
      url: `/api/playbooks/${app.playbook.id}`,
      headers: bearer(revoked.token),
    });
    expect(denied.statusCode).toBe(401);
    const deniedFeedback = await app.fastify.inject({
      method: 'POST',
      url: '/api/playbook-patches',
      headers: bearer(revoked.token),
      payload: {
        kind: 'signal_only',
        playbook_id: app.playbook.id,
        evidence: { failure_summary: 'skill missed a case', user_feedback_excerpt: FEEDBACK_EXCERPT },
        rationale: 'correction worth reviewing',
      },
    });
    expect(deniedFeedback.statusCode).toBe(401);

    // Nothing above created run records or pid files anywhere under home.
    expect(filesUnder(app.home)).toEqual([]);
    expect(fs.existsSync(path.join(app.home, 'runs'))).toBe(false);
    expect(filesUnder(app.home).filter((file) => file.endsWith('.pid'))).toEqual([]);
  });

  it('enforces runner profile and explicit allowlist on HTTP skill/feedback routes', async () => {
    const app = await buildApp();
    const DENIED_EXCERPT = 'RUNNER_SCOPED_DENIED_EXCERPT_1313';
    const ALLOWED_EXCERPT = 'RUNNER_SCOPED_ALLOWED_EXCERPT_1313';

    const issueRunner = (
      profile: 'readonly' | 'edit',
      allowedTools?: string[],
    ) =>
      app.grants.issueRunnerGrant({
        label: `runner-${profile}`,
        defaultDeck: app.deck.id,
        runId: 'run-not1313-runner',
        workspaceRoot: '/tmp/not1313-runner-ws',
        profile,
        submitter: 'fleet-submitter',
        issuer: 'fleet-dispatcher',
        ...(allowedTools !== undefined ? { allowedTools } : {}),
      });

    const getSkill = (token: string) =>
      app.fastify.inject({
        method: 'GET',
        url: `/api/playbooks/${app.playbook.id}`,
        headers: bearer(token),
      });
    const postFeedback = (token: string, excerpt: string = DENIED_EXCERPT) =>
      app.fastify.inject({
        method: 'POST',
        url: '/api/playbook-patches',
        headers: bearer(token),
        payload: {
          kind: 'signal_only',
          playbook_id: app.playbook.id,
          evidence: { failure_summary: 'runner scope case', user_feedback_excerpt: excerpt },
          rationale: 'must respect runner grant scope',
        },
      });

    // Omitted allowlist: the bound profile decides (readonly denies
    // propose_playbook_patch, allows get_playbook).
    const readonlyGrant = issueRunner('readonly');
    expect((await getSkill(readonlyGrant.token)).statusCode).toBe(200);
    const readonlyFeedback = await postFeedback(readonlyGrant.token);
    expect(readonlyFeedback.statusCode, readonlyFeedback.body).toBe(403);
    expect(readonlyFeedback.json()).toMatchObject({ error_code: 'RESOURCE_OUT_OF_SCOPE' });

    // Edit control with omitted allowlist: profile allows both routes.
    const editGrant = issueRunner('edit');
    expect((await getSkill(editGrant.token)).statusCode).toBe(200);
    expect((await postFeedback(editGrant.token, ALLOWED_EXCERPT)).statusCode).toBe(201);

    // Explicit empty allowlist denies every tool, skills included.
    const emptyGrant = issueRunner('edit', []);
    expect((await getSkill(emptyGrant.token)).statusCode).toBe(403);
    expect((await postFeedback(emptyGrant.token)).statusCode).toBe(403);

    // Explicit allowlist narrows exactly, even for an edit grant.
    const skillOnlyGrant = issueRunner('edit', ['get_playbook']);
    expect((await getSkill(skillOnlyGrant.token)).statusCode).toBe(200);
    expect((await postFeedback(skillOnlyGrant.token)).statusCode).toBe(403);

    // An allowlist cannot widen past the profile: readonly still cannot
    // file feedback even when propose_playbook_patch is listed.
    const widenedGrant = issueRunner('readonly', ['propose_playbook_patch']);
    expect((await getSkill(widenedGrant.token)).statusCode).toBe(403);
    expect((await postFeedback(widenedGrant.token)).statusCode).toBe(403);

    const signals = await app.db.listFeedbackSignals({ status: 'open' });
    expect(signals.map((signal) => signal.userFeedbackExcerpt)).toContain(ALLOWED_EXCERPT);
    expect(signals.map((signal) => signal.userFeedbackExcerpt)).not.toContain(DENIED_EXCERPT);
    expect(filesUnder(app.home)).toEqual([]);
  });
});
