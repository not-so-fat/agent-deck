# Single-host deployment

Agent Deck ships one OCI image with two commands: `backend` serves the dashboard/API and
`mcp` serves the authenticated MCP endpoint. Both commands use the same image version.
The supported topology is **one backend replica and one MCP replica on one host**.

Do not scale either role horizontally. The SQLite cache and live MCP session state are
single-host state; multiple replicas can disagree about grants and sessions and can contend
for SQLite. High availability and Kubernetes are intentionally outside this deployment.

## Persistent data and required configuration

Mount one persistent volume at **`/data`** in both roles. It contains the file store,
encrypted vault envelopes, and `agent_deck.db`, the SQLite cache. Back up `/data`, but keep
the vault key separately; a volume backup without its key is intentionally unreadable.

The backend requires these secrets/settings:

| Variable | Purpose |
| --- | --- |
| `AGENT_DECK_VAULT_KEY` | 32 random bytes encoded as base64 or 64 hex characters. Generate with `openssl rand -base64 32`. |
| `AGENT_DECK_OWNER_BOOTSTRAP_SECRET` | One-time owner sign-in/bootstrap secret; store it in the platform secret manager. |
| `AGENT_DECK_PUBLIC_URL` | Public HTTPS origin, for example `https://deck.example.com`. |
| `AGENT_DECK_HOSTED_MODE` | Must be exactly `1`. |

As an alternative to `AGENT_DECK_VAULT_KEY`, set
`AGENT_DECK_SECRET_STORE=onepassword` with the URL of a self-deployed
1Password **Connect** server (`AGENT_DECK_ONEPASSWORD_CONNECT_URL`), a
Connect API token issued by that server for the single dedicated vault
(`AGENT_DECK_ONEPASSWORD_CONNECT_TOKEN`, VPS-only), and that vault's ID
(`AGENT_DECK_ONEPASSWORD_VAULT_ID`) — or, with no Connect deployment,
`AGENT_DECK_SECRET_STORE=onepassword-sdk` with a scoped 1Password
service-account token (`AGENT_DECK_ONEPASSWORD_SERVICE_ACCOUNT_TOKEN`,
backend-only) and the same single vault ID (NOT-1484). A 1Password
service-account token is **not** accepted by Connect mode, and a Connect
token is not used in SDK mode. See [ONEPASSWORD_VAULT.md](ONEPASSWORD_VAULT.md) for
required permissions, retry limits, and rollback; switching stores never
migrates secrets implicitly. In the Compose deployment below, these variables are interpolated into the backend container from `.env`;
`AGENT_DECK_VAULT_KEY` may then be omitted.

The image fixes `AGENT_DECK_HOME=/data`. The MCP role additionally uses
`AGENT_DECK_BACKEND_URL=http://backend:8000`; that control hop is service-network-only and
must not be routed over the public internet.

Connection proof (NOT-1439, breaking on upgrade): an `/mcp` initialize without a key
must present the admin secret (`x-agent-deck-standing-admin` header) or it is refused
with the uniform 401 and no session — in hosted mode `AGENT_DECK_MCP_REQUIRE_BEARER=1`
still refuses secret-only connections, so hosted clients connect with a key. Both roles
share `/data`, so the MCP role reads the same `admin-secret` file the backend verifies
with, and sends that secret to `POST /api/trusted-session/mcp/connect-deck` (now
`requireTrustedWriter`) when it creates a session. `GET /api/launch/decks` and
`/api/launch/decks/:id/playbooks` likewise require the admin secret (every deck) or a
key (only its decks). Upgrade step for existing clients: re-run `agent-deck setup`
(and `agent-deck use <deck>` in pinned folders) so entries present the secret, issue a
key for key-only clients, then reload MCP in the host; headerless entries now get 401.

## Host-local service selection (`host-services.json`, NOT-1114)

The service and deck cards in `/data/services` and `/data/decks` are shared across hosts
(for example, synced through Git). Some cards are only reachable from one host — a
VPN-only service, say. A host that cannot reach a card names it in a host-local file,
`<AGENT_DECK_HOME>/host-services.json` (beside `agent_deck.db`, outside the synced store
directories):

```json
{ "skipServices": ["<service id>", "..."] }
```

The backend reads the file once at startup; restart the backend to apply a change (there
is no hot reload). A listed service stays parsed and indexed — deck membership, reindex,
and export are unchanged, and this host never rewrites its card or deck files because of
the selection — but the host makes no probe, re-probe, OAuth refresh, or tool-discovery
call to it, sessions never see it in their service lists, and `call_service_tool` on it
fails fast with a "not loaded on this host" error. `GET /api/services` still returns the
card, with `hostSkipped: true`, and startup logs one line naming the skipped services.

The file is never synced: keep it only on the host that needs it, and do not commit it to
the shared store. (It also never enters the store content hash, so editing it does not
trigger a reindex.) A missing file loads every service. A malformed file, or an unknown
service id, logs a warning and the backend still starts — a malformed file loads every
service, and unknown ids are ignored.

## Docker Compose on a VPS

Install Docker Engine with the Compose plugin, clone this repository, and check out the release
tag or commit you intend to deploy. Create an `.env` next to `compose.yaml`; use that same
immutable tag or commit for both image variables:

```dotenv
AGENT_DECK_IMAGE=agent-deck:<version-or-commit>
AGENT_DECK_VERSION=<version-or-commit>
AGENT_DECK_PUBLIC_URL=https://deck.example.com
AGENT_DECK_VAULT_KEY=<base64-or-hex-key>
AGENT_DECK_OWNER_BOOTSTRAP_SECRET=<long-random-bootstrap-secret>
# Alternative to AGENT_DECK_VAULT_KEY (omit the key above; see
# ONEPASSWORD_VAULT.md). compose.yaml interpolates these into the backend.
#AGENT_DECK_SECRET_STORE=onepassword
#AGENT_DECK_ONEPASSWORD_CONNECT_URL=<connect-server-base-url>
#AGENT_DECK_ONEPASSWORD_CONNECT_TOKEN=<connect-api-token>
#AGENT_DECK_ONEPASSWORD_VAULT_ID=<dedicated-vault-id>
# Alternative with no Connect deployment (NOT-1484): scoped service-account
# token for the same single dedicated vault; set the selector accordingly.
#AGENT_DECK_SECRET_STORE=onepassword-sdk
#AGENT_DECK_ONEPASSWORD_SERVICE_ACCOUNT_TOKEN=<service-account-token>
#AGENT_DECK_ONEPASSWORD_VAULT_ID=<dedicated-vault-id>
```

Build the one image from that checkout, then start exactly one copy of each role. The MCP
service has no separate build: it uses the image produced by the backend build entry.

```bash
docker compose build --pull backend
docker compose up -d --scale backend=1 --scale mcp=1
docker compose ps
curl --fail http://127.0.0.1:8000/readyz
```

There is currently no published `ghcr.io/not-so-fat/agent-deck` image. Do not run
`docker compose pull` unless your deployment team has separately published the exact image
named by `AGENT_DECK_IMAGE`.

The compose ports bind to loopback by default. Terminate HTTPS in the host's existing reverse
proxy: route the public dashboard origin to `127.0.0.1:8000` and the MCP hostname/path to
`127.0.0.1:3001`. TLS/ingress hardening is handled in WS6; do not expose either plain-HTTP
port directly. After TLS is configured, open `AGENT_DECK_PUBLIC_URL`, verify the owner sign-in
page loads, and verify `https://deck.example.com/readyz` returns 200. Record that dated VPS
check in the pull request; it is an operator gate, not a CI claim. Use the
[VPS deploy log template](#operator-gate-vps-deploy-log-not-337-template) below
for the dated log until the operator completes it.

## Health semantics

- `GET /healthz` is liveness only. A 200 means the HTTP process can answer; it does not say
  the vault or persistent state is usable.
- `GET /readyz` is readiness. It returns 200 only after the vault key parses, `/data` accepts
  a write/delete probe, and SQLite answers a query.
- A 503 body has only a stable, non-secret reason: `vault_key_missing`, `vault_key_invalid`,
  `onepassword_config_missing`, `onepassword_config_invalid`, `data_not_writable`, or
  `sqlite_unavailable`. The two `onepassword_*` reasons appear only when
  `AGENT_DECK_SECRET_STORE=onepassword` (Connect) or
  `AGENT_DECK_SECRET_STORE=onepassword-sdk` (service-account SDK) is selected.

Compose uses `/readyz` to gate the MCP role. The image-level OCI health check uses `/healthz`
so process liveness remains distinguishable from operator configuration readiness.

Both processes handle SIGTERM by refusing new connections, draining in-flight work, closing
MCP sessions and SQLite, and exiting zero. Compose gives that drain up to 10 seconds. Runtime
application logs are newline-delimited JSON on stdout.

## Railway template (two services, same image)

Create two Railway services from the same repository revision and Dockerfile; pin both builds
to the same immutable tag or commit. Do not give either service more than one replica:

| Setting | `backend` service | `mcp` service |
| --- | --- | --- |
| Image | Dockerfile build of the pinned revision | same Dockerfile build and revision |
| Start command | `backend` | `mcp` |
| Internal port | `8000` | `3001` |
| Health path | `/readyz` | `/health` |
| Volume | shared persistent disk at `/data` | same disk at `/data` |
| Private env | — | `AGENT_DECK_BACKEND_URL=http://backend.railway.internal:8000` |

Set `AGENT_DECK_HOSTED_MODE=1`, `AGENT_DECK_PUBLIC_URL`,
`AGENT_DECK_OWNER_BOOTSTRAP_SECRET`, and `AGENT_DECK_VAULT_KEY` on the backend service.
Set `AGENT_DECK_HOME=/data` and `AGENT_DECK_MCP_REQUIRE_BEARER=1` on the MCP service. Keep
the backend URL on Railway's private service network. Attach public HTTPS domains only to the
ports that must be reached by the dashboard and MCP clients.

The same contract works on any PaaS that supports two commands from one OCI image, private
service DNS, and one persistent disk visible to both processes. If a provider cannot present
one disk to both roles, use the single-host Compose deployment; do not create independent
SQLite copies or add provider-specific storage behavior to core code.

## Operator gate: VPS deploy log (NOT-337 template)

(Merged here from `docs/VPS-DEPLOY-LOG.md` under NOT-424; that file is removed
so this doc pays for `docs/DELEGATION.md` under the one-in-one-out rule in
`docs/README.md`. Content below is verbatim except the section pointer, which
now reads "above".)

Status: **PENDING** — to be completed by the operator on a fresh VPS. This log is
the acceptance evidence for AC5 and the WS5 exit predicate. CI cannot satisfy it.

### Environment

- Date (UTC):
- Host (provider, size, region):
- OS / Docker Engine / Compose plugin versions:
- Deployed commit (immutable tag or SHA, used for both `AGENT_DECK_IMAGE` and `AGENT_DECK_VERSION`):

### Steps run (from the Docker Compose on a VPS section above)

```bash
docker compose build --pull backend
docker compose up -d --scale backend=1 --scale mcp=1
docker compose ps
curl --fail http://127.0.0.1:8000/readyz
```

### Observed results (paste)

- `docker compose ps` output (exactly one `backend` and one `mcp`, both healthy):
- `curl http://127.0.0.1:8000/readyz` output (expect `{"status":"ready"}`, HTTP 200):
- Public dashboard sign-in page load at `$AGENT_DECK_PUBLIC_URL` (note HTTPS status):
- `curl https://deck.example.com/readyz` output (expect HTTP 200):

### Single-replica check

- Confirm `--scale backend=1 --scale mcp=1`, one `/data` volume shared by both
  roles, and the backend-to-MCP hop on the private compose network only.

### Secrets handling

Do not paste `AGENT_DECK_VAULT_KEY` or `AGENT_DECK_OWNER_BOOTSTRAP_SECRET` values
into this log. Record only that each was set from the secret manager.
