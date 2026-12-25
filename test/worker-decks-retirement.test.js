'use strict';
/**
 * NOT-1487: worker-decks retirement evidence.
 *
 * Covers the exit predicate against the *built* CLI:
 *  - `agent-deck --help` omits worker-decks and invoking it exits nonzero.
 *  - Catalog and session-key surfaces (`deck list`, `credential list`,
 *    default-deck resolution) still work from the built binary.
 *  - The frozen rollback export stays readable by the actual prior-release
 *    reader (the 4.0.0 shared worker-decks module, extracted from the base
 *    commit in git history and executed, not a re-typed schema) and is
 *    untouched by the new CLI.
 *  - The landed Box command-free suite result is recorded with its real
 *    agent-box PR, merge commit, command, and output; a missing, unlanded,
 *    or non-pass record blocks retirement (this test fails).
 */
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, before } = require('node:test');
const { pathToFileURL } = require('node:url');

const rootDir = path.join(__dirname, '..');
const binPath = path.join(rootDir, 'packages', 'cli', 'dist', 'bin.js');
const sharedDist = path.join(rootDir, 'packages', 'shared', 'dist', 'index.js');
const frozenExport = path.join(__dirname, 'fixtures', 'worker-decks-frozen-export.json');
const boxEvidence = path.join(__dirname, 'fixtures', 'box-command-free-evidence.json');

before(() => {
  if (!fs.existsSync(binPath)) {
    const turbo = path.join(rootDir, 'node_modules', '.bin', 'turbo');
    execFileSync(
      fs.existsSync(turbo) ? turbo : 'npx',
      fs.existsSync(turbo)
        ? ['run', 'build', '--filter=@agent-deck/cli']
        : ['turbo', 'run', 'build', '--filter=@agent-deck/cli'],
      { cwd: rootDir, stdio: 'inherit' },
    );
  }
  assert.ok(fs.existsSync(binPath), `built CLI missing at ${binPath} (build @agent-deck/cli first)`);
});

function runCli(args, homeDir) {
  const home = homeDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-retirement-'));
  try {
    const result = spawnSync(process.execPath, [binPath, ...args], {
      encoding: 'utf8',
      env: { ...process.env, AGENT_DECK_HOME: home },
      timeout: 120000,
    });
    return {
      status: result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      home,
    };
  } finally {
    if (!homeDir) fs.rmSync(home, { recursive: true, force: true });
  }
}

test('built CLI help omits worker-decks', () => {
  const help = runCli(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.ok(!help.stdout.includes('worker-decks'), 'help must omit worker-decks:\n' + help.stdout);
});

test('worker-decks invocation exits nonzero', () => {
  const show = runCli(['worker-decks', 'alpha']);
  assert.notEqual(show.status, 0, 'worker-decks <deck> must exit nonzero');
  const set = runCli(['worker-decks', 'alpha', 'beta']);
  assert.notEqual(set.status, 0, 'worker-decks <deck> <worker> must exit nonzero');
  const json = runCli(['worker-decks', 'alpha', '--json']);
  assert.notEqual(json.status, 0, 'worker-decks --json must exit nonzero');
});

test('catalog and session key fixtures still work', () => {
  const decks = runCli(['deck', 'list']);
  assert.equal(decks.status, 0, decks.stderr);
  assert.match(decks.stdout, /No decks registered/);

  const credentials = runCli(['credential', 'list']);
  assert.equal(credentials.status, 0, credentials.stderr);
  assert.match(credentials.stdout, /No credentials registered/);

  // Default-deck resolution still consults the catalog: an unknown deck is a
  // clean catalog miss (exit 1), not a crash or a stale worker-decks path.
  const unknown = runCli(['default', 'alpha']);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Deck not found: alpha/);
});

test('shared dist drops worker-decks policy code but keeps catalog helpers', async () => {
  assert.ok(fs.existsSync(sharedDist), `shared dist missing at ${sharedDist}`);
  const shared = await import(pathToFileURL(sharedDist).href);
  for (const symbol of [
    'WORKER_DECKS_FILENAME',
    'WorkerDecksFileSchema',
    'readWorkerDeckApprovals',
    'approvedWorkerDeckIds',
    'writeWorkerDeckApprovals',
  ]) {
    assert.equal(shared[symbol], undefined, `@agent-deck/shared must no longer export ${symbol}`);
  }
  for (const symbol of ['readDefaultDeck', 'writeDefaultDeck', 'resolveDefaultDeckPath']) {
    assert.equal(typeof shared[symbol], 'function', `@agent-deck/shared must keep ${symbol}`);
  }
});

// Prior-release (Deck 4.0.0) base commit: the last commit still carrying the
// shared worker-decks reader. The frozen-export test below extracts that
// exact module from git history and executes it, so readability is proven
// against the real prior reader, not a hand-copied schema.
const PRIOR_RELEASE_BASE = '989ac913434b511717e6af1fd34969b48eb7d5dd';
const PRIOR_WORKER_DECKS_MODULE = 'packages/shared/src/utils/worker-decks.ts';

test('frozen rollback export remains readable by the prior release and untouched', () => {
  const raw = fs.readFileSync(frozenExport, 'utf8');

  // The real 4.0.0 reader: `git show <base>:<module>`, written under the repo
  // (so its `zod` import resolves) and run with type stripping. It answers
  // for the frozen fixture, fails closed on corrupt data, and rejects a
  // wrong-version file — exactly the prior release's behavior.
  const priorSource = execFileSync(
    'git',
    ['show', `${PRIOR_RELEASE_BASE}:${PRIOR_WORKER_DECKS_MODULE}`],
    { cwd: rootDir, encoding: 'utf8' },
  );
  const tmpDir = fs.mkdtempSync(path.join(rootDir, 'test', '.prior-release-'));
  try {
    const priorModule = path.join(tmpDir, 'worker-decks.ts');
    fs.writeFileSync(priorModule, priorSource, 'utf8');
    const home = path.join(tmpDir, 'home');
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, 'worker-decks.json'), raw, 'utf8');
    const callerId = '11111111-1111-4111-8111-111111111111';
    const script = [
      `const m = await import(${JSON.stringify(pathToFileURL(priorModule).href)});`,
      'const home = process.argv[1];',
      'const callerId = process.argv[2];',
      'const fs = await import("node:fs");',
      'const path = await import("node:path");',
      'const out = {',
      '  approvals: m.readWorkerDeckApprovals(home),',
      '  forCaller: m.approvedWorkerDeckIds(home, callerId),',
      '};',
      'const file = path.join(home, "worker-decks.json");',
      'const good = fs.readFileSync(file, "utf8");',
      'fs.writeFileSync(file, "{not json", "utf8");',
      'out.corrupt = m.readWorkerDeckApprovals(home);',
      'fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(good), version: 2 }), "utf8");',
      'out.wrongVersion = m.readWorkerDeckApprovals(home);',
      'fs.writeFileSync(file, good, "utf8");',
      'process.stdout.write(JSON.stringify(out));',
    ].join('\n');
    const prior = spawnSync(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '-e', script, home, callerId],
      { cwd: rootDir, encoding: 'utf8', timeout: 60000 },
    );
    assert.equal(prior.status, 0, `prior-release reader failed: ${prior.stderr}`);
    const parsed = JSON.parse(prior.stdout);
    assert.deepEqual(parsed.approvals, JSON.parse(raw).approvals);
    assert.deepEqual(parsed.forCaller, JSON.parse(raw).approvals[callerId]);
    assert.deepEqual(parsed.corrupt, {}, 'corrupt file must fail closed');
    assert.deepEqual(parsed.wrongVersion, {}, 'wrong version must fail closed');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // The new CLI must not rewrite or delete the frozen rollback data.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-frozen-'));
  try {
    const target = path.join(home, 'worker-decks.json');
    fs.writeFileSync(target, raw, 'utf8');
    const attempt = runCli(['worker-decks', 'alpha', '--clear'], home);
    assert.notEqual(attempt.status, 0);
    assert.equal(fs.readFileSync(target, 'utf8'), raw, 'frozen export must be untouched');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('landed Box command-free suite result is recorded (missing evidence blocks retirement)', () => {
  // Throws when the record is absent: retirement stays blocked until the
  // landed Box command-free suite result is recorded here.
  const raw = fs.readFileSync(boxEvidence, 'utf8');
  const evidence = JSON.parse(raw);
  assert.equal(evidence.ticket, 'NOT-1487');
  assert.equal(typeof evidence.suite, 'string');
  assert.ok(evidence.suite.length > 0, 'evidence must name the Box command-free suite');
  assert.equal(evidence.result, 'pass', 'Box command-free suite must have passed before retirement');
  // The record must name the real landed Box run (NOT-1486, agent-box PR
  // #573), its merge commit, the exact suite command, and its output — a
  // bare self-written "pass", or a record pointing at any other run, blocks.
  assert.equal(evidence.agentBoxRepository, 'not-so-fat/agent-box');
  assert.equal(evidence.agentBoxPullRequest, 573);
  assert.equal(
    evidence.agentBoxPullRequestUrl,
    'https://github.com/not-so-fat/agent-box/pull/573',
  );
  assert.equal(
    evidence.agentBoxMergeCommit,
    '22a0678b3ee9d170dbbb6f5d1d94d2074d64f5a3',
    'evidence must name the landed agent-box merge commit',
  );
  assert.match(evidence.agentBoxHead, /^[0-9a-f]{40}$/);
  assert.equal(
    evidence.command,
    'python3 -m unittest discover -s tests -p test_worker_decks.py',
  );
  assert.equal(evidence.testCount, 24);
  assert.match(evidence.output, /Ran 24 tests/);
  assert.match(evidence.output, /\nOK\s*$/);
  assert.equal(evidence.mergedAt, '2026-12-25T11:14:06Z');
  assert.equal(typeof evidence.recordedAt, 'string');
  assert.ok(evidence.recordedAt.length > 0);
  assert.equal(evidence.frozenExportFixture, 'test/fixtures/worker-decks-frozen-export.json');
  assert.ok(fs.existsSync(path.join(rootDir, evidence.frozenExportFixture)));
});
