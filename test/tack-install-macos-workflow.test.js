'use strict';
/**
 * NOT-1776: macOS tack-install lives on the self-hosted Mac, not hosted
 * runners, and must never block CI's required jobs or releases.
 *
 * Structural contract for .github/workflows (the ticket's agent-checkable
 * acceptance criteria are textual workflow properties):
 *  - no hosted `macos-latest` runner anywhere in workflows;
 *  - Ubuntu tack-install stays in ci.yml (ubuntu-24.04, 20-min timeout,
 *    npm ci + bash tests/tack-install.sh);
 *  - the macOS leg is a separate workflow on [self-hosted, macOS, ARM64]
 *    with the 20-minute timeout, the same-repo fork guard, PR-keyed
 *    cancel-in-progress concurrency, contents: read, and the external-
 *    contributor approval assumption documented;
 *  - ci.yml's event coverage, draft exclusion and docs-only `changes`
 *    filter are preserved in the Mac workflow;
 *  - release.yml never waits on the Mac workflow.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const rootDir = path.join(__dirname, '..');
const workflowsDir = path.join(rootDir, '.github', 'workflows');
const read = (name) => fs.readFileSync(path.join(workflowsDir, name), 'utf8');

// Slice one job's YAML (from its 2-space-indented key to the next job/EOF)
// so assertions bind to the tack-install job, not a neighbouring job.
function jobSection(workflow, job) {
  const start = workflow.indexOf(`  ${job}:\n`);
  assert.notEqual(start, -1, `job ${job} missing`);
  const rest = workflow.slice(start + job.length + 4);
  const next = rest.search(/\n  [a-z][a-z0-9-]*:\n/);
  return next === -1 ? workflow.slice(start) : workflow.slice(start, start + job.length + 4 + next);
}

const ci = read('ci.yml');
const mac = read('tack-install-macos.yml');
const release = read('release.yml');

test('no hosted macOS runner remains in any workflow', () => {
  for (const file of fs.readdirSync(workflowsDir).filter((f) => f.endsWith('.yml'))) {
    assert.equal(
      read(file).includes('macos-latest'),
      false,
      `${file} still references macos-latest`,
    );
  }
});

test('Ubuntu tack-install remains in ci.yml with its check and steps', () => {
  const job = jobSection(ci, 'tack-install');
  assert.match(job, /os: \[ubuntu-24\.04\]/, 'ci tack-install matrix is Ubuntu 24.04 only');
  assert.equal(/runs-on:[^\n]*self-hosted/.test(job), false, 'ci tack-install must not need the Mac');
  assert.match(job, /timeout-minutes: 20/);
  assert.match(job, /needs: changes/);
  assert.match(job, /needs\.changes\.outputs\.code != 'false'/);
  assert.match(job, /github\.event\.pull_request\.draft != true/);
  assert.match(job, /run: npm ci/);
  assert.match(job, /run: bash tests\/tack-install\.sh/);
});

test('Mac tack-install runs on the self-hosted ARM64 Mac with the 20-minute timeout', () => {
  const job = jobSection(mac, 'tack-install');
  assert.match(job, /runs-on: \[self-hosted, macOS, ARM64\]/);
  assert.match(job, /timeout-minutes: 20/);
  assert.match(job, /run: npm ci/);
  assert.match(job, /run: bash tests\/tack-install\.sh/);
  assert.match(job, /node-version: 22\.x/);
  assert.match(job, /persist-credentials: false/);
});

test('fork PRs skip the Mac job via the same-repo guard', () => {
  const job = jobSection(mac, 'tack-install');
  assert.ok(
    job.includes(
      "github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository",
    ),
    'same-repo guard missing from Mac tack-install job',
  );
});

test('Mac workflow concurrency is PR-keyed and cancels stale PR work', () => {
  assert.ok(
    mac.includes(
      'group: tack-install-macos-${{ github.event.pull_request.number || github.run_id }}',
    ),
    'workflow-specific concurrency key missing',
  );
  assert.match(mac, /concurrency:[\s\S]*?cancel-in-progress: true/);
});

test('Mac workflow preserves ci.yml events, draft exclusion and the changes filter', () => {
  for (const snippet of [
    'branches: [ main ]',
    'types: [ opened, synchronize, reopened, ready_for_review ]',
    'github.event.pull_request.draft != true',
    'needs.changes.outputs.code != \'false\'',
  ]) {
    assert.ok(mac.includes(snippet), `Mac workflow missing: ${snippet}`);
    assert.ok(ci.includes(snippet), `ci.yml missing: ${snippet}`);
  }
  const changes = jobSection(mac, 'changes');
  assert.match(changes, /docs\/\*\)/);
  assert.match(changes, /pull-requests: read/);
});

test('Mac workflow is contents-read-only and documents the external-contributor assumption', () => {
  assert.match(mac, /permissions:\s*\n\s+contents: read/);
  assert.ok(
    mac.includes('Require approval for all external contributors'),
    'public-repo approval assumption not documented',
  );
});

test('release workflow does not wait for the Mac workflow', () => {
  assert.equal(release.includes('tack-install'), false, 'release.yml must not need tack-install');
  assert.equal(release.includes('tack-install-macos'), false);
  assert.equal(release.includes('workflow_run'), false, 'release.yml must not chain off the Mac run');
});
