'use strict';
/**
 * NOT-1487: worker-decks retirement evidence.
 *
 * Covers the exit predicate against the *built* CLI:
 *  - `agent-deck --help` omits worker-decks and invoking it exits nonzero.
 *  - Catalog and session-key surfaces (`deck list`, `credential list`,
 *    default-deck resolution) still work from the built binary.
 *  - The frozen rollback export stays readable in the prior-release
 *    worker-decks.json v1 format and is untouched by the new CLI.
 *  - The landed Box command-free suite result is recorded; a missing or
 *    non-pass record blocks retirement (this test fails).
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

test('frozen rollback export remains readable by the prior release and untouched', () => {
  // Prior-release (Deck 4.0.0) worker-decks.json v1 shape, replicated here so
  // the fixture is checked against the format the previous release reads:
  // { version: 1, approvals: Record<callerId, workerId[]>, updatedAt: string }.
  const raw = fs.readFileSync(frozenExport, 'utf8');
  const parsed = JSON.parse(raw);
  assert.equal(parsed.version, 1);
  assert.equal(typeof parsed.updatedAt, 'string');
  assert.ok(parsed.updatedAt.length > 0);
  assert.equal(typeof parsed.approvals, 'object');
  assert.ok(parsed.approvals !== null && !Array.isArray(parsed.approvals));
  const entries = Object.entries(parsed.approvals);
  assert.ok(entries.length > 0, 'frozen export must carry at least one caller');
  for (const [callerId, workerIds] of entries) {
    assert.ok(callerId.length > 0);
    assert.ok(Array.isArray(workerIds) && workerIds.length > 0);
    for (const workerId of workerIds) assert.equal(typeof workerId, 'string');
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
  assert.equal(typeof evidence.recordedAt, 'string');
  assert.ok(evidence.recordedAt.length > 0);
  assert.equal(evidence.frozenExportFixture, 'test/fixtures/worker-decks-frozen-export.json');
  assert.ok(fs.existsSync(path.join(rootDir, evidence.frozenExportFixture)));
});
