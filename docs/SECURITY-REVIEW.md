# Security review — public npm distribution (NOT-1643)

Redacted review of the Agent Deck CLI, backend, and shared packages as
packed for npm, plus the full Git history that produced them. Written for
the Tack anonymous-install decision: a stranger must be able to install
`@agent-deck/cli` with no private access, and the owner must retain
existing functionality on upgrade. No sensitive values appear in this
document — findings are described by kind, count, and location class only.

- Reviewed tree: the `4.1.2` release candidate at `4cf8172`, plus this
  PR's later commits through the merged release tip `661e88c` (merge of
  `origin/main` `ee2caaa`, NOT-1648 Skill interop, into this branch).
  History was rescanned for this refresh across **every reachable
  ref**: all branch refs and all tags were fetched into a disposable
  namespace so that `--all` matches a full clone (a single-branch
  checkout only sees this PR's branch). At scan HEAD `661e88c`,
  `git rev-list --all --count` = **609 commits** — 585 reachable from
  HEAD and **24 reachable only from other branches**. Every scan
  below covers all 609 commits at that scan HEAD, and the 24
  outside-HEAD commits were additionally diffed on their own to
  confirm each one introduces no new finding class (zero new secret
  candidates, new tailnet hosts, home-path segments, Huddo
  references, CGNAT addresses, or env/DB files — details in the
  table). Since the previous (611-commit at `bcdd04e`) scan, HEAD
  gained three commits — `07c9329` (the previous review refresh),
  `ee2caaa` (NOT-1648: backend Skill interop, 11 files), and the
  merge `661e88c` — while the five commits named in that refresh as
  reachable only from other refs (`fc0d672`, `debae5c`, `e198728`,
  `7216589`, `d1b8c52`) are no longer present in the fetched object
  store (their refs no longer exist remotely), accounting for the
  totals: HEAD 582 → 585 and outside-HEAD 29 → 24 (611 + 3 − 5 =
  609). The two commits added since `07c9329` were rescanned on
  their own for this refresh (`git log -p --no-walk ee2caaa
  661e88c`; the merge carries the same diff as `ee2caaa`): zero
  secret-pattern matches in either bare-prefix or token-value form,
  zero CGNAT addresses, zero `/Users/…` or `/home/…` segments, zero
  Huddo references, no `.env*`/`.db`/`.sqlite*` files, and no new
  author/committer identity class (the merge author is a localhost
  identity). Their only tailnet text is the same single trailer
  host already counted, in `ee2caaa`'s co-author message trailer —
  not a new distinct host. This refresh commit is the child of
  scan HEAD `661e88c` and touches only this document, so at the new
  HEAD the reachable totals are 610 (`--all`) and 586 (HEAD) with
  the outside-HEAD count unchanged at 24; it adds no finding class
  either (its only pattern-family text is this review's own
  discussion of pattern names).
- Artifacts reviewed: `npm pack` tarballs for `@agent-deck/shared`,
  `@agent-deck/backend`, `@agent-deck/cli` (rebuilt and packed at the
  merged tip `661e88c` for this refresh: `npm pack --dry-run --json`
  inventories 174 shared, 631 backend, and 258 CLI files, the backend
  inventory now including `dist/playbooks/skill-interop.js` and its
  `.d.ts` behind the new `./playbooks/skill-interop` export),
  their `package.json` manifests, and the committed
  `package-lock.json`. The merge changed no dependency: the backend
  manifest diff is the single new export entry, the CLI/shared
  manifests and the lockfile are untouched by the merge, and
  `npm run release:check` passes at the merged tip. Tarball contents
  were rescanned file-by-file at this tip: zero secret-shaped
  values, tailnet hosts, Huddo references, CGNAT addresses, or
  absolute home paths in any packed file, except the previously
  noted placeholder comment (`/Users/x/y` example) in the CLI's
  `host-connection` output. The added Skill-interop code was read
  directly: it parses/exports `SKILL.md` text locally (filesystem
  reads only of paths its caller supplies), makes no network
  requests, opens no listener, and spawns no process; its two new
  routes keep the existing trust model (`POST
  /api/playbooks/skill-import` is dashboard-only; `GET
  /api/playbooks/:id/skill-export` is dashboard or bound-deck-scoped
  for agents, per the route-policy registry).
- Automated gate added with this review: `tests/tack-install.sh`
  (CI: `tack-install` job pinned to `ubuntu-24.04` and macOS). The gate
  installs the packed tarballs into a clean HOME with `AGENT_DECK_HOME`
  pinned inside the temp workdir and the related home/DB/auth/port
  config overrides unset — `AGENT_DECK_HOME` resolves before `HOME`, so
  pinning it (and re-pinning it in cleanup's `stop`) proves the gate
  cannot write to or stop an operator's real store/daemon even when
  invoked with those variables set — and exercises
  `agent-deck --version`, a strict-exit-0 `setup`, loopback-only
  backend **and** MCP listeners, the fail-closed wildcard-bind guard,
  and a real MCP initialize/tools exchange with per-deck grant
  enforcement (a key minted for one deck binds it and is refused the
  other deck at initialize with HTTP 403 specifically, not just any
  non-200).

## Release decision

**The `4.1.2` artifact passes and must be the version published for
anonymous install — now expressly including the merged NOT-1648
Skill-interop code at tip `661e88c`, which was rescanned above (history,
packed files, manifests, and routes) with no new finding class. The
already-public `4.1.1` must not be reused:**
`4.1.1` predates the fail-closed bind guard below, and
`scripts/release-publish.mjs` skips any version already on npm — so
the reviewed fix cannot reach an anonymous installer under `4.1.1`.
All publishable manifests, internal pins, `server.json`, plugin
manifests, the lockfile, and the CHANGELOG are synchronized at
`4.1.2` (`npm run release:check` passes); the operator publishes
`4.1.2` through the existing trusted-publishing flow. The packed
tarballs contain no secrets, no owner configuration, no private
modules, and no install hooks; every dependency resolves from
`registry.npmjs.org`. A clean-HOME install of the packed tarballs runs
`agent-deck --version` (exit 0), `setup` (exit 0 required), and
`start` with loopback-only backend and MCP listeners, and answers a
real MCP request with per-deck grants enforced (proven by
`tests/tack-install.sh`).

**The Git history must not be mirrored as a new public source root
as-is.** It contains owner-identifying metadata (below) that the npm
tarball does not carry. For any future public source mirror use a clean
fresh root (or scrub trailers/fixtures in a rewritten history); the
npm-only release path is unaffected. Existing public exposure of the
history is an operator escalation (containment/rotation decisions are
operator-owned, not part of this PR).

## Code and packed-file findings

Scans covered secret-shaped values (`sk-ant-…`, `ghp_…`, `github_pat_…`,
Slack `xox[bpas]-…`, 1Password `ops_eyJ…`, AWS keys, PEM private keys,
Google API keys), tailnet MagicDNS hosts, CGNAT addresses, Huddo room
references, vault paths, and absolute home-directory paths — in the
working tree, in every packed file, and across full history.

| Finding | Tree | Packed tarballs | History (609 commits reachable from all branch+tag refs at scan HEAD `661e88c`; the 24 outside-HEAD commits separately introduce no new class in any row below, and neither do the two commits added since `07c9329` — `ee2caaa` and merge `661e88c`) |
| --- | --- | --- | --- |
| Live-secret-shaped values | none (0 candidates) | none | none (0 token-shaped candidates across all 609 commits at scan HEAD in full-history diff scan: `git log --all -p` filtered for `sk-ant-…`, `ghp_…`, `github_pat_…`, Slack `xox[bpas]-…`, 1Password `ops_eyJ…`, AWS `AKIA…`, PEM private keys, Google API keys, each requiring a token-length suffix; bare prefix mentions remain only this review's own pattern names, the docs' literal `xoxp-…` prefixes, and one short synthetic Slack-shaped fixture string in a credential-manager unit test. The 24 outside-HEAD commits alone and the two added commits on their own score 0 on every pattern, bare-prefix forms included for the added pair) |
| Tailnet hosts (`*.ts.net`) | placeholders only (`example…`, `host.example…` in tests/docs) | none non-placeholder | 1 distinct real-looking host in author/committer email trailers of 10 commits (5 reachable from HEAD, 5 only on other branches at this scan; `git log --all --format='%ae %ce'`); the same host also appears in `ee2caaa`'s co-author message trailer (the single tailnet occurrence in the added pair's diffs/messages); 1 further distinct host referenced in message/diff text on the HEAD side (the retired tailnet worker listener), as counted in prior scans. The outside-HEAD commits add no new distinct tailnet host — only the same trailer host on their 5 trailer-carrying commits |
| Huddo rooms | none outside this document | none | none outside this document (0 occurrences in the outside-HEAD diffs and in the added pair; pickaxe `git log --all -S huddo` / `-S Huddo` touches only commits that wrote or refreshed this review) |
| CGNAT `100.64.0.0/10` addresses | RFC 6598 test ranges in destination-guard tests (e.g. range boundaries) | test fixtures only where shipped | same test ranges; 0 occurrences in the outside-HEAD commits and 0 in the added pair |
| Absolute home paths | placeholders/example names in tests and docs, plus the public GitHub org handle already printed in `LICENSE`/`package.json` | placeholder comment only (`/Users/x/y` example in the CLI's `host-connection` output) | same classes; the outside-HEAD diffs and messages and the added pair's diffs/messages contain zero `/Users/…` and zero `/home/…` segments, so no new home-path, vault-path, or personal-username occurrence exists outside HEAD. Outside-HEAD and added-commit author/committer identities likewise add no new personal identity beyond the public org handle, an automated dependency-update bot, and a localhost merge identity |
| Env files / databases | none tracked at HEAD | none (dry-run inventory asserted by the gate) | early SQLite snapshots committed then deleted on the HEAD side (contents not reproduced here); the outside-HEAD commits touch 54 distinct paths and no `.env*`/`.db`/`.sqlite*` file, and the added pair's 11 files include none either |
| Decision fixtures (`docs/decisions/fixtures/…`) | probe transcripts under `docs/`; env-var **names** only, token value shown as a redaction marker, plus session ids and an exec path under a home prefix | **not packed** (each package's `files` allowlist is `dist` + `LICENSE` (+ `static-ui` for backend)) | present in history; exclude from any fresh-root mirror |

Notes:

- The owner name that appears in paths is the public GitHub/npm org
  handle already present in `LICENSE`, `package.json` `author`, and
  repository URLs. No other personal username was found beyond
  placeholder/example names.
- Slack token strings in docs are literal prefixes (`xoxp-…`) in
  workaround guides — no token values.
- `package-lock.json`: 1,166 resolved URLs are
  `https://registry.npmjs.org/…`; the 4 remaining resolved entries are
  the workspace links (`packages/shared`, `packages/backend`,
  `packages/cli`, `apps/agent-deck`). No private registry, git, or file
  dependencies anywhere in the graph (asserted continuously by
  `tests/tack-install.sh`).

## Pre-fix defect evidence (defect-specific)

Each entry below was re-run for this refresh; excerpts are the exact
failing assertions, not unrelated failures.

- **Wildcard bind (the shipped defect).** The new gate run against the
  pre-fix tree (`ae4541f`, the public `4.1.1` code) in a clean-HOME
  offline install fails at the bind section:
  `[tack-install] FAIL: backend started on a wildcard bind without hosted mode (still running after 15s)`
  — i.e. `HOST=0.0.0.0` started the unauthenticated local surface.
  At `4.1.2` the same section passes: the entrypoint refuses with
  `refusing non-loopback bind` before `listen()`.
- **Version cannot reach installers at `4.1.1`.** Pre-fix, every
  publishable manifest is `4.1.1`, and `scripts/release-publish.mjs`
  skips versions already live
  (`Skip ${name}@${version} — already on npm`). Since `4.1.1` is
  already public and predates the guard, the fix is unbumpable under
  that version — hence the synchronized `4.1.2` bump in this PR.
- **Setup success was not required.** The first gate draft accepted a
  nonzero `setup --client claude` exit whenever output matched
  `Status line|status line`, so a half-completed setup (statusline
  written, later step failed) passed. The gate now fails on any
  nonzero setup exit; at `4.1.2` setup exits 0 in the clean HOME, so
  the strict check passes legitimately.
- **MCP/grants were unexercised.** The first gate draft probed only
  backend `/health` after `start`; it contained no MCP initialize, no
  MCP tool call, and no grant check (`get_session_context` absent).
  The gate now performs a real MCP initialize + `get_session_context`,
  mints an alpha-only key, observes HTTP 403 binding the other deck,
  and binds the granted deck — all on the packed install.
- **Private-module exclusion at the merged tip (mutation).** Because
  the backend gained substantial shipped code after the previous
  refresh (the NOT-1648 Skill-interop export), the private-module
  criterion was re-proven at `661e88c` by mutation rather than by
  exemption: adding a fixture dependency
  (`@agent-deck/private-fixture: file:../private-fixture`) to the
  backend manifest makes the gate fail at the packed-manifest
  section with `@agent-deck/backend: unexpected dependency
  @agent-deck/private-fixture` and `@agent-deck/backend:
  non-registry dep spec @agent-deck/private-fixture@file:../private-fixture`
  (exit 1). With the mutation reverted, the unmodified gate passes
  at the same tip (`AGENT_DECK_TACK_OFFLINE=1 bash
  tests/tack-install.sh` → `PASS — anonymous Tack install works with
  private features absent (version 4.1.2)`, including the new
  Skill-interop files in the backend tarball).

## Authentication, admin bootstrap, and listeners

- **Defaults are loopback.** Backend API binds `HOST` (default
  `127.0.0.1`, port 8000/`PORT`); MCP binds `AGENT_DECK_MCP_HOST`
  (default `127.0.0.1`, port 1110 via the CLI, 3001 standalone). The CLI
  passes `AGENT_DECK_HOST` (default `127.0.0.1`) to both children and
  every status/open/setup path defaults the same way.
- **Fail-closed bind guard (added in this PR).** Both standalone
  entrypoints now refuse a non-loopback bind unless hosted mode is
  enabled (`packages/backend/src/config/bind-host.ts`, unit-tested).
  Previously a stray `HOST=0.0.0.0` (common on PaaS images) would have
  published the unauthenticated local surface. Docker/Compose already
  pair their container-side wildcard binds with
  `AGENT_DECK_HOSTED_MODE=1`, and Compose publishes host ports on
  `127.0.0.1` by default, so existing deployments are unaffected.
- **Local mode trust model (unchanged, documented).** On loopback with
  hosted mode off, local processes are trusted (the local-MCP model):
  no network credential is needed, but decks/keys/playbooks are scoped
  per deck and per-deck grants still apply. This is safe only because
  the bind is loopback — hence the guard above.
- **Hosted mode (opt-in).** `AGENT_DECK_HOSTED_MODE=1` requires an HTTPS
  `AGENT_DECK_PUBLIC_URL`, gates every non-public route behind dashboard
  sign-in (12h idle / 7d absolute sessions, sign-in rate-limited) or an
  admin-secret bearer, enforces same-origin mutations, and rate-limits.
  Health/readiness endpoints are the only public routes.
- **Admin bootstrap.** The standing-admin secret is generated locally
  (`randomBytes(32)`, base64url) on first server start, stored at
  `~/.agent-deck/admin-secret` with directory `0700` and file `0600`;
  `AGENT_DECK_ADMIN_SECRET` (≥32 chars) overrides. Verification hashes
  both sides and uses `timingSafeEqual`. `agent-deck setup` writes this
  local secret into the user's own client configs (e.g. Muse
  `settings.json`) — by design, same trust boundary as the file itself;
  a stranger installing from npm generates their own on first run.
  Nothing is embedded in the tarball.
- **Owner bootstrap.** Dashboard owner creation requires the
  `AGENT_DECK_OWNER_BOOTSTRAP_SECRET` env value (unset/empty fails
  closed); only a scrypt hash + salt are persisted.
- **Retired surfaces.** The former tailnet worker listener (port 2211,
  per-run grants) was retired in NOT-1393 and removed from startup;
  no env var in the current build opens a second listener.
- **Vault.** Default secret store is the OS keychain (macOS) or, when
  selected by env, an encrypted file store / 1Password (Connect or
  scoped SDK token) / in-memory dev store. No vault path or credential
  ships in the artifact; production on non-macOS without a configured
  store fails closed with setup instructions. The install gate
  therefore supplies a throwaway `AGENT_DECK_VAULT_KEY` for its
  clean-HOME `start` check (the documented encrypted-file path),
  deleted with the temp HOME on exit.

## Install hooks and downloads

- None of the three publishable packages declares
  `preinstall`/`install`/`postinstall`. `prepublishOnly` runs only at
  publish time in the monorepo and is stripped/no-op for consumers
  (asserted by the gate on the packed manifests).
- The managed updater (`agent-deck upgrade`/auto-upgrade) reads only
  `https://registry.npmjs.org/@agent-deck/cli/latest` and installs via
  npm prefix staging. No other download origin is contacted by the
  installer path. (Third-party MCP services a user registers on their
  own deck are the user's choice and out of scope here.)
- `@anthropic-ai/claude-agent-sdk` is a declared CLI dependency with no
  import in current CLI sources; it is a public registry package and
  does not affect the anonymous install, but the owner may wish to drop
  it in a later cleanup. It is not a private module.

## Private features

No concerning feature needed to be split out: the review found no
private module in the three publishable packages, and the dependency
graph contains only public registry packages. The one post-review
addition, the backend's public `./playbooks/skill-interop` export
(NOT-1648), is ordinary library code shipped deliberately for reuse
by installers such as Tack (see `docs/SKILL_INTEROP.md`): it adds no
dependency beyond the backend's existing public set, carries no
embedded deck data (its base64url state block is generated at export
time from the exporting user's own deck), and opens no listener —
its import route is dashboard-only and its export route is
bound-deck-scoped, so it introduces no new unauthenticated surface.
`tests/tack-install.sh`
fails if a future pack adds a private path, a non-registry dependency,
an install hook, a fourth `@agent-deck/*` package, or a non-MIT manifest
— re-proven at the merged tip by the mutation in "Pre-fix defect
evidence" above, not by exemption.
Existing private deployments keep working through the preserved local
surface (setup, local MCP, per-deck grants, hosted mode) — the only
behavior change is refusing unauthenticated non-loopback binds.

## Operator handoff (before release sign-off)

1. Existing GitHub history exposure (one tailnet host in 10 commit
   email trailers across all refs at scan HEAD `661e88c` — 5 HEAD-side,
   5 on other branches — plus the same host in `ee2caaa`'s co-author
   message trailer,
   decision fixtures, early deleted DB snapshots) — escalate
   privately; decide on history scrubbing/fresh-root mirror vs.
   accepting the current public history. Do not mirror this history
   verbatim to a new public remote.
2. Publish **`4.1.2`** (not `4.1.1` — already public and pre-fix; the
   publisher skips live versions) on npm under MIT via the existing
   trusted-publishing release flow; record version + commit +
   integrity from the tarballs.
3. On a fresh signed-out machine, attach redacted logs for
   `npm view @agent-deck/cli@VERSION version license` and a clean
   `npm install @agent-deck/cli@VERSION` from `registry.npmjs.org`,
   then `node_modules/.bin/agent-deck --version`.
4. Update the owner box `core/versions.env` pins through the existing
   release process and attach fresh/upgrade evidence on Ubuntu and
   macOS (owner features configured) alongside the CI `tack-install`
   runs (no private modules).
