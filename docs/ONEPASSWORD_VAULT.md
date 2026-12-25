# Dedicated-vault 1Password secret store (NOT-1285, NOT-1484)

Agent Deck stores credentials behind the `SecretStore` interface
(`get`/`set`/`delete`/`has`). The default remains unchanged: the local
encrypted file store when `AGENT_DECK_VAULT_KEY` is supplied, macOS Keychain
on a Mac, and the dev file store outside production. The 1Password stores are
explicit opt-ins for a single-host VPS deployment, in two modes:

- **Connect mode** (`AGENT_DECK_SECRET_STORE=onepassword`, NOT-1285): uses
  the 1Password **Connect** REST API against a Connect server you deploy
  yourself (for example in Docker on the same VPS). It does not accept a
  1Password service-account token: Connect is a separately deployed server
  issuing its own API tokens. Do not point the URL at
  `https://api.1password.com` expecting a service-account token to work
  there. See "Connect mode" below.
- **Service-account SDK mode** (`AGENT_DECK_SECRET_STORE=onepassword-sdk`,
  NOT-1484): uses `@1password/sdk` with a scoped 1Password service-account
  token — **no Connect deployment and no Connect URL**. Both modes pin the
  same single dedicated vault ID and share the same bounded retry and
  fail-closed behavior. See "Service-account SDK mode" below.

## Service-account SDK mode (no Connect, NOT-1484)

Use this when the VPS operator has one dedicated vault and a scoped
service account, and does not want to deploy 1Password Connect. Backend
settings (exact names; token and vault ID are both required, there is no
Connect URL in this mode):

```dotenv
AGENT_DECK_SECRET_STORE=onepassword-sdk
# Required: service-account token for the dedicated vault (backend-only;
# never commit it, never put it on workers — Agent Deck strips it).
AGENT_DECK_ONEPASSWORD_SERVICE_ACCOUNT_TOKEN=<service-account-token>
# Required: the one vault ID this process may use.
AGENT_DECK_ONEPASSWORD_VAULT_ID=<dedicated-vault-id>
```

In Compose, set these in the adjacent `.env`; `compose.yaml` interpolates
`AGENT_DECK_ONEPASSWORD_SERVICE_ACCOUNT_TOKEN` and
`AGENT_DECK_ONEPASSWORD_VAULT_ID` into the **backend** service only (never
the `mcp` service). With the SDK selector set, `AGENT_DECK_VAULT_KEY` is no
longer required and readiness (`/readyz`) checks the SDK configuration
instead, reusing the stable reasons `onepassword_config_missing` /
`onepassword_config_invalid`. Selecting the store never happens implicitly,
and local mode makes zero provider calls.

### Required permissions (SDK mode)

- Create a 1Password **service account** granted access to **one vault
  only** — the dedicated Agent Deck vault — with permission to create,
  read, update, and delete items in that vault. Do not grant access to any
  other vault. (Granting the service account more vaults than the pinned
  one does not widen Agent Deck: the store pins
  `AGENT_DECK_ONEPASSWORD_VAULT_ID`, addresses every SDK call to that vault
  only, and rejects fail-closed (`OnePasswordVaultMismatchError`) any item
  the provider returns from another vault.)
- Provision the service-account token from the host environment / platform
  secret manager on the VPS only. Never commit it and never paste it into
  logs, tickets, or chat. Agent Deck strips it from every worker child
  environment (daemon-only secret denylist in `worker-env.ts`), error
  messages never echo the token, a secret value, or a provider payload,
  and readiness/diagnostics expose only stable reason codes.
- Each credential is stored as a 1Password item titled with its vault
  account name (for example the credential id or
  `oauth-tokens:<service-id>`), in a single concealed field titled
  `value`. Reads resolve the title through the pinned vault's item list
  and then fetch the matched item by ID.

### Limits and retry behavior (SDK mode)

Identical bounds to Connect mode: one operation makes at most **3
attempts** (first try plus **2 retries**) for throttling and transient
failures, with exponential backoff; missing/invalid credentials surface
immediately without retries; after retries are exhausted there is **no
plaintext or local fallback** — existing stores are left untouched and a
failed create/rotate does not commit metadata. See "Limits and retry
behavior" below for the Connect-mode wording of the same contract.

### Rollback (SDK mode)

Configuration-only, no implicit migration in either direction: unset
`AGENT_DECK_SECRET_STORE=onepassword-sdk` and the
`AGENT_DECK_ONEPASSWORD_SERVICE_ACCOUNT_TOKEN` /
`AGENT_DECK_ONEPASSWORD_VAULT_ID` variables, then restart; the previous
local default (encrypted file with `AGENT_DECK_VAULT_KEY`, or Keychain)
applies again. Switching from SDK mode to Connect mode (or vice versa) is
the same kind of change: edit the selector and credential variables and
restart — secrets written in the old mode stay only in 1Password in that
mode until you re-enter or rotate them in the new store. Revoke or rotate
the service-account token in 1Password as part of rollback if it is no
longer needed.

## Connect mode

```dotenv
AGENT_DECK_SECRET_STORE=onepassword
# Required: base URL of your self-deployed Connect server (no default).
AGENT_DECK_ONEPASSWORD_CONNECT_URL=<connect-server-base-url>
# Required: Connect API token issued by that server for the dedicated vault.
AGENT_DECK_ONEPASSWORD_CONNECT_TOKEN=<connect-api-token>
AGENT_DECK_ONEPASSWORD_VAULT_ID=<dedicated-vault-id>
```

With the 1Password selector set, `AGENT_DECK_VAULT_KEY` is no longer
required and readiness (`/readyz`) checks the 1Password configuration
instead (`onepassword_config_missing` / `onepassword_config_invalid`).
Selecting the store never happens implicitly, and local mode makes zero
provider calls.

## Required permissions

Deploy a 1Password **Connect server** used only by Agent Deck on the VPS,
backed by credentials that can reach the dedicated vault, and issue a
Connect API token from it:

- Scope the Connect token to **one vault only** — the dedicated Agent Deck
  vault — with permission to create, read, update, and delete items in that
  vault.
- Do not grant access to any other vault. The store pins the single
  configured vault ID (`AGENT_DECK_ONEPASSWORD_VAULT_ID`): every operation
  is scoped to that vault, and an item returned from any other vault is
  rejected fail-closed (`OnePasswordVaultMismatchError`).
- Keep the Connect token VPS-only: supply it through the host environment
  or the platform secret manager, never commit it, and never paste it into
  logs, tickets, or chat. Agent Deck strips it from every worker child
  environment (daemon-only secret denylist), and error messages never echo
  the token, a secret value, or a provider response body. Protect the
  Connect server's own vault credentials the same way; Agent Deck only ever
  holds the Connect token and URL.

Each credential is stored as a 1Password item titled with its vault account
name (for example the credential id or `oauth-tokens:<service-id>`), in a
single concealed field labelled `value`. Reads resolve the title through
the vault's item list and then fetch the matched item by UUID — the
item-details route is only ever addressed by UUID, never by title.

## Limits and retry behavior

- One operation makes at most **3 attempts**: the first try plus **2
  retries**. Retries apply only to throttling (HTTP 429) and transient
  provider/network failures (HTTP 5xx, connection errors), with exponential
  backoff (200 ms, then 400 ms) — or the provider's `Retry-After` value when
  it sends one, capped at 60 s.
- After the bounded retries are exhausted, throttling surfaces as
  `OnePasswordThrottledError` and other transient failures as
  `OnePasswordProviderError`. Missing or invalid credentials (absent env,
  HTTP 401/403) surface immediately as `OnePasswordConfigError` /
  `OnePasswordAuthError` without retries.
- Creates are never blindly re-POSTed: a network error or 5xx can lose
  the response after Connect committed the item, and titles are not an
  idempotency key, so a second POST would leave a duplicate secret
  behind. After such an ambiguous failure the store reconciles by title
  lookup and adopts the committed item (updating it by UUID if needed)
  before retrying; a 429 was rejected before processing and retries
  directly.
- There is **no plaintext or local fallback**: a failed operation leaves
  existing stores untouched. A credential create/rotate that cannot reach
  1Password does not write the secret anywhere else and does not commit
  metadata, and a failed rotation leaves the previous secret readable.

Provider-side rate limits still apply; if 1Password throttles the Connect
server's account, surface-level errors are expected until throttling
subsides.

## Rollback (no implicit migration)

Switching stores never copies secrets in either direction:

- **Enabling** 1Password does not migrate existing local secrets into
  1Password. Credentials already in the local store stay there; enter or
  rotate them again through the normal credential APIs if they should live
  in 1Password.
- **Rolling back** is configuration-only: unset
  `AGENT_DECK_SECRET_STORE` (`onepassword` for Connect mode,
  `onepassword-sdk` for service-account SDK mode) and the
  `AGENT_DECK_ONEPASSWORD_*` variables, then restart. The previous local
  default (encrypted file with `AGENT_DECK_VAULT_KEY`, or Keychain)
  applies again. Secrets written to 1Password while it was selected remain
  only in 1Password until you re-enter or rotate them locally.

Because a rollback does not move data, plan the cutover: either accept
re-entering affected credentials after switching, or rotate them into the
new store during the switch window.
