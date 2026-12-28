# Security review — public npm distribution (NOT-1643)

Redacted review of the Agent Deck CLI, backend, and shared packages as
packed for npm, plus the full Git history that produced them. Written for
the Tack anonymous-install decision: a stranger must be able to install
`@agent-deck/cli` with no private access, and the owner must retain
existing functionality on upgrade. No sensitive values appear in this
document — findings are described by kind, count, and location class only.

- Reviewed tree: `4.1.1` (HEAD at review time) plus all 569 commits in
  `git log --all`.
- Artifacts reviewed: `npm pack` tarballs for `@agent-deck/shared`,
  `@agent-deck/backend`, `@agent-deck/cli` (built from this tree), their
  `package.json` manifests, and the committed `package-lock.json`.
- Automated gate added with this review: `tests/tack-install.sh`
  (CI: `tack-install` job on Ubuntu 24.04 and macOS).

## Release decision

**The npm artifact passes and may be reused for anonymous install.**
The packed tarballs contain no secrets, no owner configuration, no
private modules, and no install hooks; every dependency resolves from
`registry.npmjs.org`. A clean-HOME install of the packed tarballs runs
`agent-deck --version` (exit 0), `setup`, and `start` with loopback-only
listeners (proven by `tests/tack-install.sh`).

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

| Finding | Tree | Packed tarballs | History |
| --- | --- | --- | --- |
| Live-secret-shaped values | none (0 candidates) | none | none (0 candidates in 569 commits) |
| Tailnet hosts (`*.ts.net`) | placeholders only (`example…`, `host.example…` in tests/docs) | none non-placeholder | 1 distinct real-looking host in commit-message trailers of 10 commits (co-author email domain) |
| Huddo rooms | none | none | none |
| CGNAT `100.64.0.0/10` addresses | RFC 6598 test ranges in destination-guard tests (e.g. range boundaries) | test fixtures only where shipped | same test ranges |
| Absolute home paths | 84 occurrences, 9 distinct prefixes: placeholders/example names in tests and docs, plus the public GitHub org handle already printed in `LICENSE`/`package.json` | 1 placeholder occurrence in a code comment (`/Users/<single-char>/…` example) | same classes |
| Env files / databases | none tracked at HEAD | none (dry-run inventory asserted by the gate) | 2 early SQLite snapshots committed then deleted; both contain only empty tables (0 rows) — verified by table/row counts, contents not reproduced here |
| Decision fixtures (`docs/decisions/fixtures/…`) | probe transcripts under `docs/`; env-var **names** only, token value shown as a redaction marker, plus session ids and an exec path under a home prefix | **not packed** (each package's `files` allowlist is `dist` + `LICENSE` (+ `static-ui` for backend)) | present in history; exclude from any fresh-root mirror |

Notes:

- The owner name that appears in paths is the public GitHub/npm org
  handle already present in `LICENSE`, `package.json` `author`, and
  repository URLs. No other personal username was found beyond
  placeholder/example names.
- Slack token strings in docs are literal prefixes (`xoxp-…`) in
  workaround guides — no token values.
- `package-lock.json`: all 1,166 resolved URLs are
  `https://registry.npmjs.org/…`; the remaining entries are workspace
  links. No private registry, git, or file dependencies anywhere in the
  graph (asserted continuously by `tests/tack-install.sh`).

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
graph contains only public registry packages. `tests/tack-install.sh`
fails if a future pack adds a private path, a non-registry dependency,
an install hook, a fourth `@agent-deck/*` package, or a non-MIT manifest.
Existing private deployments keep working through the preserved local
surface (setup, local MCP, per-deck grants, hosted mode) — the only
behavior change is refusing unauthenticated non-loopback binds.

## Operator handoff (before release sign-off)

1. Existing GitHub history exposure (tailnet host in 10 commit trailers,
   decision fixtures, early deleted DB snapshots) — escalate privately;
   decide on history scrubbing/fresh-root mirror vs. accepting the
   current public history. Do not mirror this history verbatim to a new
   public remote.
2. Publish (or confirm) the reviewed version on npm under MIT via the
   existing trusted-publishing release flow; record version + commit +
   integrity from the tarballs.
3. On a fresh signed-out machine, attach redacted logs for
   `npm view @agent-deck/cli@VERSION version license` and a clean
   `npm install @agent-deck/cli@VERSION` from `registry.npmjs.org`,
   then `node_modules/.bin/agent-deck --version`.
4. Update the owner box `core/versions.env` pins through the existing
   release process and attach fresh/upgrade evidence on Ubuntu and
   macOS (owner features configured) alongside the CI `tack-install`
   runs (no private modules).
