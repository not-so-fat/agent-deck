# NOT-1189 — agent-deck CI time and coverage audit

**Date:** 2026-12-24 · **Base audited:** `4a3e75e46dbc23d958cdb722f26482320fef50eb` (main,
NOT-1435 #344) · **Scope:** audit only — no workflow, production, or configuration
change is made by this report. **Owner for follow-ups:** repo owner (`not-so-fat`;
Yusuke if unassigned, per the 2026-12-15 brief).

Inputs: the 2026-12-15 brief (`2026-12-15-ci-bloat-research-result.md`, agent-deck
row: PR CI 2m48s incl. queue), its Dec 14 samples, and refreshed samples pulled
read-only on 2026-12-24 (last 100 runs per routine workflow). No CI run was
triggered, rerun, or dispatched for this audit.

## Verdict

**Retain the baseline. One follow-up is justified; no time saving is.**

- Ready-PR feedback is inside budget: median CI elapsed 166s (last 100 runs,
  success only) against the ≤4m ready target, and the parallel Plumber (median
  73s) and HOL (65s) workflows finish well before CI, so they add **0s wall-clock**
  on the ready path.
- The one defect worth fixing is not speed: routine-workflow concurrency
  (`cancel-in-progress: true` on `github.ref`) also cancels **main** pushes, and
  cancelled main runs exist in history (below). Main checks therefore do not
  *guarantee* finishing. Fix proposed in §9; not applied here (audit-only ticket).
- Everything else the brief candidate named — shared path decisions, scanner
  coverage, container isolation — is already either in place (Dec 3, #287) or
  saves runner-seconds only on a public repo (standard runners unbilled), at a
  coverage risk that exceeds the saving. Each is assessed with numbers in §7–§8.

## 1. Refreshed samples (queue separated)

Elapsed = run `createdAt → updatedAt` (includes queue). Queue below =
`createdAt → first job startedAt`; heavy-job queue includes the serial
`changes` classifier job. All runs success unless stated.

| Sample | Workflow elapsed | Queue to 1st job | Heavy jobs start | build-and-test | container-smoke | Plumber | HOL scan |
|---|---|---|---|---|---|---|---|
| PR Dec 14, [49401759633](https://github.com/not-so-fat/agent-deck/actions/runs/49401759633) (CI) + [Plumber](https://github.com/not-so-fat/agent-deck/actions/runs/49401759538) + [HOL](https://github.com/not-so-fat/agent-deck/actions/runs/49401759513) | 168s / 58s / 82s | ~2s | ~11s | 156s | 65s | 48s | 78s |
| Main Dec 14, [49402318735](https://github.com/not-so-fat/agent-deck/actions/runs/49402318735) + [Plumber](https://github.com/not-so-fat/agent-deck/actions/runs/49402318739) + [HOL](https://github.com/not-so-fat/agent-deck/actions/runs/49402319202) | 139s / 67s / 62s | ~3s | ~8s | 130s | 65s | 57s | 58s |
| PR Dec 24, [51670083468](https://github.com/not-so-fat/agent-deck/actions/runs/51670083468) | 168s | 7s | 19s | 148s | 70s | 63s ([run](https://github.com/not-so-fat/agent-deck/actions/runs/51670083298)) | 65s ([run](https://github.com/not-so-fat/agent-deck/actions/runs/51670083476)) |
| Main Dec 24, [51670642501](https://github.com/not-so-fat/agent-deck/actions/runs/51670642501) @ `4a3e75e` | 183s | 8s | 17s | 166s | 71s | 59s ([run](https://github.com/not-so-fat/agent-deck/actions/runs/51670642515)) | 54s ([run](https://github.com/not-so-fat/agent-deck/actions/runs/51670642458)) |

Last-100-runs medians (success only, queue included in elapsed):

| Workflow | PR n | PR median | Push (main) n | Push median | Cancelled in 100 |
|---|---|---|---|---|---|
| CI | 33 | 166s (120–222s) | 24 | 175s (129–203s) | 1 PR |
| Plumber | 37 | 73s | 24 | 72s | 1 PR |
| HOL Plugin Scanner | 37 | 65s | 24 | 65s | 1 PR |

38 of the last 100 CI runs concluded `skipped` — draft-PR synchronizes where
every job is skipped (~8s run, no runner job executed, e.g.
[51452554200](https://github.com/not-so-fat/agent-deck/actions/runs/51452554200)).
That meets the draft ≤30s hosted-decision target with 0 runner minutes; it is
record churn, not cost.

Step breakdown inside `build-and-test` (main Dec 24, 166s job):
install 16s · lint 10s · build 15s · **tests 105s** · type-check 9s · bench 3s ·
checkout/setup-node ~5s. Tests are ~63% of the job and ~57% of workflow elapsed.
Dec 14 main for comparison: install 12s · lint 9s · build 10s · tests 82s ·
type-check 6s. The Dec 24 PR run: tests 92s of a 148s job. Single-run variance
is large; do not read a trend into one pair — the medians above are the trend.

## 2. Before/after for equivalent jobs

Same jobs, Dec 14 brief samples vs Dec 24 refresh (workflows unchanged except
the suite and workflow-adjacent code):

| Job | Dec 14 PR | Dec 24 PR | Dec 14 main | Dec 24 main |
|---|---|---|---|---|
| `changes` classifier | 7s | 6s | 3s | 2s |
| `build-and-test` | 156s | 148s | 130s | 166s |
| `container-smoke` | 65s | 70s | 65s | 71s |
| `plumber` (job) | 48s | ~50s | 57s | 59s |
| HOL `scan` (job) | 78s | ~55s | 58s | 54s |

Tracked test files went **341 → 314** between main `d9b03ff` (Dec 14) and HEAD
`4a3e75e` (Dec 24) — retirements in NOT-1393-era work outweighed additions — yet
the tests step did not shrink proportionally (main 82s → 105s, PR 95s → 92s).
File count is not the cost driver; per-case work inside the remaining files is.

## 3. Workflow inventory at HEAD

| Workflow | Triggers | Jobs (timeout) | Concurrency | Notes |
|---|---|---|---|---|
| `ci.yml` | push main; PR opened/synchronize/reopened/ready_for_review | `changes` 5m → `build-and-test` 20m ∥ `container-smoke` 15m | per workflow+ref, **cancel-in-progress: true incl. main** | setup-node npm cache; `npm install` (after `release:check`); non-draft + not-docs-only gate per job |
| `plumber.yml` | same | `changes` 5m → `plumber` 10m | same, incl. main | byte-identical `changes` job to `ci.yml` (verified: 1,674 chars equal); `min-points: 85` |
| `hol-plugin-scanner.yml` | same | `scan` 10m | same, incl. main | **no classifier, by design** — scans `plugin_dir "."` incl. docs; `min_score: 80`, fail on high |
| `release.yml` | tag `v*` only | `publish` 30m | group `release`, cancel: false | correctly isolated from branch cancellation |

All jobs have `timeout-minutes`. Draft PRs start runs whose jobs all skip
(check names still report). `ready_for_review` is subscribed; `converted_to_draft`
is not, so converting ready → draft does not cancel an in-flight run — it will
finish and report, which is harmless but wastes one run's minutes when it happens.

Branch ruleset `Protect default branch` (id 24510455, active) requires a PR and
non-fast-forward, but lists **no required status checks**. So the workflows'
"skipped job satisfies the required check" comments describe a Dealer-side
expectation, not a GitHub ruleset guarantee — a skipped-everything run does not
block merge at the GitHub level. (The classic branch-protection endpoint returns
403 to this token; the rulesets API above is the read used.)

`actionlint` 1.7.12 passes on all four workflows at HEAD.

## 4. Test inventory and skips

314 tracked `*.test.ts(x)` files: backend 177 · cli 72 · frontend 41 · shared 24.
All run through Vitest via Turbo (`npm run test:ci` = retired-tools check +
native rebuild + `turbo run test`, each workspace's own `vitest.config.ts` with
the shared NOT-801 isolation global setup). There is no test selection: every
non-draft, non-docs-only PR and every main push runs the whole suite once in
`build-and-test`, followed by type-check and the NOT-189 session-context bench.

Static skip scan of the 314 files: `.skip`/`.todo`/`.only` markers **0**. The
conditional skips that do exist:

| Site | Condition | Effect on Linux CI |
|---|---|---|
| `mcp-oauth-discovery.integration.test.ts:52,66` | `describe.skipIf(process.env.RUN_MCP_SMOKE !== '1')` | Both live groups (preset OAuth discovery incl. Linear/Figma/Slack presets, auto-setup PKCE) **skip on every CI run**. Deliberate (live endpoints), but CI provides zero live-discovery coverage. |
| `setup.test.ts:859` "setup --menubar alone installs only the SwiftBar plugin" | `it.skipIf(platform !== 'darwin')` | **Never runs in CI** — there is no macOS runner. The only coverage is a developer Mac running the suite locally. |
| `setup.test.ts:542,590`, `mcp-config.test.ts:1033` | `it.skipIf(win32)` | Run on Linux; irrelevant here, relevant only to a future Windows matrix. |
| `test-isolation/d4-sockets.test.ts:477,493,576` | `ctx.skip(...)` at runtime | Skips only when synthetic listeners/ports are unavailable in the host env. |

No quarantined tests exist as a list; flakiness handling is per-test timeouts
(backend overrides Vitest's 5s default to 20s test/hook timeouts, explicitly
because the 2-core CI runner runs ~10× slower than a dev laptop).

## 5. Container smoke, measured separately

`container-smoke` is already its own parallel job in `ci.yml` (not a step of
`build-and-test`). Step timings, main Dec 24 (71s job): **docker build 63s** ·
start container 1s · `/healthz` + `/readyz` verify 1s · cleanup 1s · checkout 1s.
Dec 14 both samples: build 56–57s of a 65s job. The actual smoke assertion is
~2–3s; 89% of the job is image construction.

That build re-runs `npm ci && npm run build && npm prune` inside a fresh
`node:24-bookworm-slim` build stage (`Dockerfile`) — the same install+build that
`build-and-test` just performed on a different runner. There is no layer cache
(`cache-from`/registry cache) configured, so every run pays full price.

Wall-clock cost on the ready path is nevertheless **0s**: at 65–71s the job
finishes ~80–95s before `build-and-test` (148–166s) on every sample above.
Moving it to main-only or nightly would save ~70 runner-seconds per PR (public
repo: unbilled) and would delay Dockerfile/entrypoint/healthcheck breakage
detection until after merge. Not justified. If runner pressure ever appears,
the first lever is a build cache keyed on `Dockerfile`+lockfile, not removal.

## 6. Controlled local experiment (classifier)

No `node_modules` in this checkout and Docker is absent locally, so the suite
and image build could not be re-timed on this machine; hosted step timings
above carry those numbers. What was run locally is the `changes` classifier
core, mirrored exactly from `ci.yml` (same `git grep` over
`packages apps scripts ':!*.md'`), 3 repetitions each:

| Case | Hosted-logic result | Local median |
|---|---|---|
| `docs/ci-audit-not-1189.md` (unreferenced) | `code=false` → expensive jobs skip | 8.6ms |
| `docs/FRIEND_PATH.md` (basename referenced by `friend-path-docs.test.ts`) | `code=true` → everything runs | 10.7ms |
| code path in list | `code=true` | ~0ms |
| empty file list | `code=true` (fail-closed: count must be >0) | 0ms |

Classification logic is ~0.01s; the hosted `changes` job's 2–7s is runner start
+ checkout + `gh api` pagination. Classifier failure modes are fail-closed in
the hosted version: API error aborts the job (downstream `if` treats
missing output as run-everything), ≥3000 files → run everything, empty list →
run everything. Residual risk is in the safe direction except one: a doc that
tests read *without* its basename appearing in `packages/apps/scripts` (e.g.
constructed from fragments, or read via `docs/` directory listing) would be
classified docs-only and its consumer tests skipped. No such case was found —
`friend-path-docs.test.ts` contains the literal basename — but the heuristic is
basename-matching, and a future doc read any other way silently loses coverage.

## 7. Overlap map — Plumber and HOL vs CI

| Concern | CI (`ci.yml`) | Plumber (`plumber.yml`) | HOL (`hol-plugin-scanner.yml`) |
|---|---|---|---|
| Scanner/check input | whole workspace: lint, build, 314 test files, types, bench | workflow/repo hygiene scoring (`.plumber.yaml`, extends built-in baseline; gate 85 pts) | plugin bundle at repo root (`plugin_dir "."`, `.plugin-scanner.toml` ignores `apps/** packages/** scripts/** docs/** misc/**`); score ≥80, fail on high severity |
| Docs-only PR | skips expensive jobs (classifier) | skips (classifier) | **runs** — deliberate, documented in-workflow |
| Draft PR | jobs skip | jobs skip | job skips |
| Overlap with CI | — | `changes` job byte-identical; checkout; concurrency boilerplate | checkout; concurrency boilerplate only |
| Cross-reference | — | `.plumber.yaml` explicitly trusts the HOL scanner action | Plumber scores the HOL action's presence as authorized |

The duplication is real but small and safe-direction: two `changes` jobs cost
~2–7s of runner time each per event (checkout + one paginated API call), run in
parallel across workflows, so wall saving from sharing is **0s** — the ready
gate waits on CI (166s median), not on Plumber (73s) or HOL (65s). Sharing via
merging workflows would also fuse permissions (`security-events: write`,
Plumber's `id-token: write` for score-push) into the test workflow and couple
check names/rerun granularity. Extracting a composite action removes drift
risk (today: none, blocks are identical) without saving time. Maintenance
hygiene only; not a time change, and not bundled into the §9 follow-up.

HOL on docs-only PRs costs ~55–65s runner time and 0s wall (parallel, finishes
first). Its scanned input per `.plugin-scanner.toml` excludes `docs/**`, so a
docs-only skip could be argued input-preserving — but the scanner action's own
input handling is upstream and version-pinned by SHA; proving a docs-only PR
can never change HOL's verdict requires trusting that ignore list plus the
action's defaults. The brief candidate says "retain scanner coverage." Keep
HOL as-is.

## 8. Do main checks finish? — not guaranteed (the one defect)

All three routine workflows set, verbatim:

```yaml
concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: true
```

For `push` events `github.ref` is `refs/heads/main` for every main push, so a
second merge landing while main CI is mid-run **cancels the earlier main run**.
History confirms this is not theoretical — cancelled *push* runs on main:

| Run | Created | Jobs at cancel |
|---|---|---|
| [47179257637](https://github.com/not-so-fat/agent-deck/actions/runs/47179257637) | 2026-12-03T18:55Z | `build-and-test`, `container-smoke` cancelled |
| [47203650971](https://github.com/not-so-fat/agent-deck/actions/runs/47203650971) | 2026-12-03T21:09Z | `build-and-test` cancelled after 2m29s |
| [47544909553](https://github.com/not-so-fat/agent-deck/actions/runs/47544909553) | 2026-12-05T16:56Z | `build-and-test` cancelled after 2m43s |
| [47573957576](https://github.com/not-so-fat/agent-deck/actions/runs/47573957576) | 2026-12-05T21:56Z | all jobs cancelled within 6s |

In the last 100 CI runs (Dec 23–24) no main push was cancelled — pushes were
spaced wider than the ~3m run — but the mechanism guarantees loss whenever two
merges land within one run's duration. The 2026-12-15 brief candidate named
exactly this ("Stop superseding main verification"), and the CI-hygiene
playbook requires main verification to never be cancelled for a later push.
`release.yml` already does this correctly (`cancel-in-progress: false`).

## 9. Existing follow-up, and the one proposed change

Existing follow-up first: the Dec 3 GHA-budget work
([#287](https://github.com/not-so-fat/agent-deck/pull/287), `fd59c5f`) already
landed ready-PR types, draft skips, the docs classifier in both workflows,
per-job timeouts, and per-workflow/ref concurrency. The Dec 15 brief's
agent-deck candidate was written against samples from Dec 14 — i.e. *after*
#287 — so "share path decisions / retain scanners / isolate container" was
already the state being measured, not a proposal to re-apply. No open GitHub
issue or PR was found for NOT-1189 or CI timing (searched 2026-12-24).

**Proposed follow-up (not applied — audit-only ticket), owner: repo owner.**
In `ci.yml`, `plumber.yml`, `hol-plugin-scanner.yml`, make cancellation
PR-only so main runs queue instead of dying:

```yaml
concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
```

Acceptance for that follow-up: `actionlint` clean; a synthetic pull_request
run still supersedes its predecessor; two rapid main pushes both reach a
terminal `success`/`failure` conclusion (none `cancelled` by a sibling);
check names unchanged. Expected saving: none in minutes — this buys
*completion guarantee* for main, at the price of main runs queueing serially
under merge bursts (each ≤ ~3m).

Explicitly **not** proposed, with reasons in §5/§7: merging Plumber/HOL into
CI, docs-only skip for HOL, moving `container-smoke` off PRs, sharing the
classifier for time savings, and any trusted-verification shortcut on main
(the brief's ≤1m main target presupposes a Dealer validation record that does
not exist for this repo; full main CI stays until that is built and proven).

## 10. Coverage risks and unknowns retained

- **Live OAuth discovery never runs in CI** (`RUN_MCP_SMOKE` unset): preset
  discovery/auto-setup against real provider endpoints is local-only.
- **macOS menubar setup test never runs in CI** (darwin-only, no mac runner):
  SwiftBar install path is covered only on a developer Mac.
- **Classifier basename heuristic** (§6): a future doc consumed without its
  basename in code/tests would be skipped as docs-only, silently.
- **No GitHub-required status checks** (§3): merge protection for these check
  names lives outside the ruleset (Dealer gate). If that gate ever trusts a
  `skipped` run as "ran", docs-only/draft semantics here would let it through.
- **Unknowns:** queue statistics beyond the sampled runs (medians include
  queue; per-run queue was sampled, not enumerated for all 100); runner-minute
  billing (public repo — treated as unbilled standard runners); whether the
  four historical cancelled main runs were each superseded by a specific
  successor push (mechanism is in the YAML; successor correlation not traced).
- **Local rerun limits:** this checkout has no `node_modules` and no Docker,
  so suite/image timings are hosted measurements, not local reproductions.

## 11. Baseline retained

No workflow or production file changes. Baseline = HEAD `4a3e75e` workflows as
inventoried in §3, samples in §1–§2 as the before-state for the §9 follow-up.
Budgets at baseline: ready PR median 166s ≤ 4m ✓ · queue to heavy jobs
≤19s sampled ✓ · draft decision ~8s skipped run, 0 runner jobs ✓ · main full
run 175s median — retained deliberately until trusted verification exists ·
timeouts present on every job ✓ · main completion guarantee ✗ (§8, the one
follow-up).

