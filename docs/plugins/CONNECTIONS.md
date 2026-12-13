# Kavora Secure Plugin Connections

Architecture, security model, provider OAuth setup, schema and runtime integration for per-user connections. For rollout/history reconciliation, backup, health and recovery see the [production runbook](../PRODUCTION_RUNBOOK.md); for actual test boundaries see [Testing](../TESTING.md).

> For the exact HTTP request/response contract consumed by frontend UI components, see [`docs/plugins/CONNECTION-API.md`](./CONNECTION-API.md).

---

## 1. Security Architecture & Core Invariants

1. **Zero new API routes**: All connection lifecycle actions and OAuth callbacks run through the existing `src/app/api/tools/route.ts` endpoint using a strictly validated discriminated `action` contract, preserving legacy `GET /api/tools` (including its synchronous no-arg overload) and legacy `POST /api/tools` execution.
2. **Verified account identity only (fail-closed)**:
   - Persistent third-party credentials are bound strictly to verified Supabase Auth user UUIDs resolved via `getAuthedUser(request)` (`src/server/supabase/user.ts`), which verifies the Bearer JWT against `${SUPABASE_URL}/auth/v1/user` using `SUPABASE_SERVICE_ROLE_KEY`.
   - Anonymous guest workspace cookies (`kavora_owner` in `src/server/identity/owner.ts`) are **never** accepted for plugin connections — they fall back to a development-only guest identity and do not represent verified accounts.
   - When Supabase Auth verification is not configured on the deployment, endpoints fail closed with **`503 AUTH_UNAVAILABLE`**. When configured but no valid Bearer JWT is sent, endpoints fail closed with **`401 UNAUTHENTICATED`**.
3. **Authenticated encryption at rest (AES-256-GCM)**:
   - Implemented in `src/server/plugins/connections/crypto.ts` using `node:crypto`.
   - Every access token, refresh token, and in-flight PKCE `code_verifier` is encrypted with a fresh 96-bit CSPRNG IV and 128-bit authentication tag.
   - Versioned envelope format: `v1:<8-hex-kid>:<iv_b64url>:<tag_b64url>:<ciphertext_b64url>`.
   - Contextual Additional Authenticated Data (AAD) binds every ciphertext to its exact owner, provider, and column purpose:
     - Tokens: `kavora:plugin:v1:(access_token|refresh_token):<owner_uuid>:<provider>`
     - PKCE verifier: `kavora:plugin:v1:pkce_verifier:<owner_uuid>:<provider>:<state_sha256_hex>`
     - Copying ciphertext across rows, users, providers, or columns immediately fails GCM tag verification.
   - Key material is read exclusively from server-only `KAVORA_PLUGIN_ENCRYPTION_KEY` (32 decoded bytes: 64 hex chars or 43/44 base64/base64url chars). If `NEXT_PUBLIC_KAVORA_PLUGIN_ENCRYPTION_KEY` is defined — or if the key value matches any `NEXT_PUBLIC_*` variable — crypto fails closed with **`503 ENCRYPTION_UNAVAILABLE`**.
4. **OAuth 2.0 CSRF, Replay, Mix-Up, and Open-Redirect Defenses**:
   - **PKCE S256** (`code_challenge` + `code_challenge_method=S256`) on all 5 providers; encrypted `code_verifier` stored server-side.
   - **Single-use `state`**: 256-bit CSPRNG token; only its SHA-256 hex digest (`state_hash`) is persisted. Consumed atomically via `SELECT ... FOR UPDATE` in `kavora_consume_plugin_oauth_state` (10-minute TTL, cap 10 active pending states per owner).
   - **Browser-binding cookie**: `POST plugin.connection.start` sets `kavora_plugin_oauth` (`Path=/api/tools; HttpOnly; Secure; SameSite=Lax; Max-Age=600`). Only its SHA-256 digest is stored. On callback, the RPC verifies `browser_binding_hash` _before_ marking `consumed_at`, stopping both login CSRF and cross-user state-exhaustion DoS. If an `Authorization: Bearer` header is also present on callback, it must match `state.owner_id` (`403 ACCOUNT_MISMATCH`).
   - **Exact redirect URI validation**: Authoritative redirect URI is derived server-side (`KAVORA_PLUGIN_<PROVIDER>_REDIRECT_URI` > `KAVORA_PLUGIN_OAUTH_BASE_URL` > `NEXT_PUBLIC_SITE_URL` > verified request origin). Client-supplied `redirectUri` must match byte-for-byte. Callback requests must match the stored `redirect_uri` after stripping standard provider parameters.
   - **Provider & issuer mix-up defense**: Callback query `provider` must match `state.provider`; RFC 9207 `iss` parameter is verified against `provider.expectedIssuer` (e.g. `https://vercel.com`).
   - **Open-redirect defense**: `returnTo` only allows same-origin relative paths starting with a single `/`. Blocks absolute URLs, `//evil.com`, backslashes, controls, malformed and nested unsafe encodings. Duplicate callback parameters (including encoded key aliases) and simultaneous `code`/`error` are rejected before consuming state.
   - **Callback response headers**: Always sets `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, and clears `kavora_plugin_oauth` (`Max-Age=0`).
5. **Outbound provider HTTP hardening** (`src/server/plugins/providers/http.ts`):
   - Hardcoded HTTPS host allowlist covering only the 5 official provider domains.
   - `redirect: 'error'`, `cache: 'no-store'`, 10-second timeout chained with `request.signal`, and 256 KB response size cap.
   - Raw upstream error bodies are never echoed back to clients or logged with secrets.
6. **Zero secret leakage**:
   - `listConnectionsByOwner` never even selects `access_token_encrypted` or `refresh_token_encrypted` from PostgreSQL (it reads the stored generated boolean column `has_refresh_token`).
   - Upsert, rotate, and transition RPCs return secret-free JSON projections.
   - `toPublicConnection` applies a strict field allowlist and strips any sensitive key pattern from `accountMetadata`.
7. **Concurrent rotating refresh tokens (optimistic CAS)**:
   - `kavora_rotate_plugin_tokens` locks the row `FOR UPDATE` and raises SQLSTATE `40001` on `token_version` mismatch.
   - On conflict, `PluginConnectionService` reloads the row: if a peer request just rotated the token successfully, it returns the fresh credential instead of spuriously failing parallel tool calls; otherwise it returns `409 CONCURRENT_MODIFICATION`. The additive runtime-safety migration also adds a version-checked status transition, so a stale `invalid_grant` cannot wipe a successfully rotated credential.

---

## 2. Database Migration (`supabase/migrations/20261206120000_plugin_connections.sql`)

The original connection migration is additive. Apply all tracked follow-ups in order, including `20261211003000_audit_runtime_safety.sql` before deploying this service and `20261211003216_plugin_tool_execution_audit.sql`. The tool-audit version resolves an old duplicate timestamp: inspect deployed history/schema using the [runbook](../PRODUCTION_RUNBOOK.md#2-safe-migration-rollout-and-history-reconciliation), never blindly repair it. If recovering a deployment through the Supabase SQL Editor, run the **entire** migration file shown in the heading, not only the connection table: OAuth persistence also requires the state/event tables and the atomic RPCs. Review it through your normal Supabase deployment pipeline before applying it to production.

The route expects `public.kavora_plugin_connections` and uses `owner_id`, `access_token_encrypted`, `refresh_token_encrypted`, and `token_expires_at`—not a plaintext `plugin_connections` table. Do not store raw OAuth tokens or grant clients direct table access. A successful empty PostgREST result (`[]`) is a normal disconnected account; a missing/out-of-date schema remains a storage error and is logged with a safe PostgREST code.

### Tables

| Table                                    | Purpose                                             | Key Constraints                                                                                                                                                                                                                                                                                          |
| ---------------------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `public.kavora_plugin_connections`       | One encrypted connection per `(owner_id, provider)` | `owner_id uuid not null`, conditional FK to `auth.users(id) on delete cascade`, unique `(owner_id, provider)`, `v1:%` check on encrypted columns, stored generated `has_refresh_token boolean`, `status` enum check, `status <> 'connected' or access_token_encrypted is not null`, `token_version >= 1` |
| `public.kavora_plugin_oauth_states`      | Short-lived, single-use OAuth states (10 min TTL)   | `state_hash` unique 64-hex, `browser_binding_hash` 64-hex, `code_verifier_encrypted` `v1:%`, `consumed_at` single-use marker                                                                                                                                                                             |
| `public.kavora_plugin_connection_events` | Append-only credential-free audit log               | No token/secret columns; `UPDATE` privilege withheld even from `service_role`; `20261211003216_plugin_tool_execution_audit.sql` widens `event_type` with `tool_executed` / `tool_failed` and adds bounded `tool_name`, `duration_ms`, `trace_id` columns (no new grants)                                 |

### RLS & Grants

- `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` on all 3 tables.
- All privileges revoked from `PUBLIC`, `anon`, and `authenticated` on all 3 tables and all connection RPCs (7 original plus the additive version-checked transition).
- Explicit `service_role`-only policies and minimal table/execute grants.

### Atomic Postgres RPCs (`SECURITY INVOKER`, pinned `search_path = pg_catalog, public`, `statement_timeout = '5s'`, `lock_timeout = '2s'`)

1. `kavora_create_plugin_oauth_state` — enforces max 10 active pending states per owner (raises `54000` when exceeded), inserts state, emits `oauth_started` audit event.
2. `kavora_consume_plugin_oauth_state` — locks row `FOR UPDATE`; validates `browser_binding_hash` before consuming; returns `{ outcome: 'consumed' | 'not_found' | 'binding_mismatch' | 'expired' | 'replayed', state? }`; logs `oauth_replayed` on replay.
3. `kavora_upsert_plugin_connection` — upserts `(owner_id, provider)` atomically, emits `connected` / `reconnected` event, returns secret-free JSON projection.
4. `kavora_rotate_plugin_tokens` — checks `expected_token_version` `FOR UPDATE` (raises `40001` on conflict), updates ciphertext & `token_version + 1`, emits `refreshed` event.
5. `kavora_transition_plugin_connection_status` — transitions status (`expired`, `needs_reauth`, `revoked`, `disconnected`, `error`, or verified `connected`), optionally zeroes out encrypted tokens.
6. `kavora_delete_plugin_connection` — deletes the owner's connection row, clears any unconsumed OAuth states for `(owner_id, provider)`, emits `disconnected` audit event.
7. `kavora_purge_expired_plugin_oauth_states` — housekeeping RPC suitable for scheduled cron cleanup of expired/consumed states.
8. `kavora_transition_plugin_status_if_version` (runtime-safety upgrade) — locks the owner/provider/connection at the expected token version before the existing atomic status+event transition; stale responses return null.

The state-quota check and insert are serialized per owner with a transaction advisory lock across app instances. `pg_cron` is optional; verify installed job execution separately, not from migration success alone.

---

## 3. Official Provider Matrix & OAuth Setup

Every adapter was verified directly against official 2026 provider documentation. **Providers do not share identical auth/permission semantics** — read the caveats carefully before registering OAuth apps.

Default callback URL pattern (unless overridden via `KAVORA_PLUGIN_<PROVIDER>_REDIRECT_URI`):

```text
https://<your-domain>/api/tools?action=plugin.connection.callback&provider=<provider>
```

> If a provider app registration console disallows query parameters on redirect URIs, set `KAVORA_PLUGIN_<PROVIDER>_REDIRECT_URI=https://<your-domain>/api/tools` — `GET /api/tools` also recognizes callbacks containing `state` + (`code` | `error`) and enforces exact match against the stored URI.

| Provider                     | Authorize / Token / Refresh / Identity / Revoke                                                                                                                                                                 | PKCE                | Refresh Token Behavior                                                                                                     | Remote Revocation                                                                  | Provider-Specific Caveats                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **GitHub** (`github.ts`)     | `github.com/login/oauth/authorize` · `github.com/login/oauth/access_token` · `api.github.com/user` (`X-GitHub-Api-Version: 2026-03-10`) · `DELETE api.github.com/applications/{client_id}/grant`                | S256                | Expiring GitHub App user tokens: 8 h access (`28800` s) + 6 mo refresh (`15897600` s). Mandatory for new apps Jan 5, 2027. | Supported (`204 No Content`, Basic auth)                                           | Set `KAVORA_PLUGIN_GITHUB_APP_TYPE=github_app` (default; only `offline_access` query scope allowed — configure fine-grained permissions in GitHub App settings) or `oauth_app` (scopes `read:user`, `user:email`, etc.). Token endpoint returns **HTTP 200 with `{ error }`** on failures — handled explicitly.                                                                                                                                                    |
| **Supabase** (`supabase.ts`) | `api.supabase.com/v1/oauth/authorize` · `api.supabase.com/v1/oauth/token` (Basic) · `api.supabase.com/v1/organizations` (403 fallback `/v1/projects`) · `POST api.supabase.com/v1/oauth/revoke` (**JSON** body) | S256                | Access ~24 h (`86400` s) + refresh token                                                                                   | Experimental/Beta (`204`, JSON body `{ client_id, client_secret, refresh_token }`) | `scope` query param on `/authorize` is **deprecated**; configure scoped permissions (`organizations:read`, `projects:read`, etc.) in the Supabase OAuth App dashboard. Supports optional `organizationSlug` OR `projectRef` (mutually exclusive). `redirect_uri` + `state` must stay ≤ 4 kB.                                                                                                                                                                       |
| **Vercel** (`vercel.ts`)     | `vercel.com/oauth/authorize` · `api.vercel.com/login/oauth/token` (Basic) · `api.vercel.com/login/oauth/userinfo` · `POST api.vercel.com/login/oauth/token/revoke` (Basic, form `token`)                        | **Required** (S256) | Access 1 h (`3600` s); refresh 30 d, **rotates on every refresh**                                                          | Supported (revoking access token also revokes refresh token)                       | Uses Sign in with Vercel (`iss=https://vercel.com`, verified per RFC 9207). `openid` scope is required; default scopes `openid profile email offline_access`.                                                                                                                                                                                                                                                                                                      |
| **Linear** (`linear.ts`)     | `linear.app/oauth/authorize` · `api.linear.app/oauth/token` (form `client_id` + `client_secret`) · GraphQL `POST api.linear.app/graphql` (`viewer` + `organization`) · `POST api.linear.app/oauth/revoke`       | S256                | Access 24 h (`86399` s); refresh 30 d, **rotates on every refresh** (migrated Apr 1, 2026)                                 | Supported (`200` revoked, `400` already revoked)                                   | Authorize uses comma-separated scopes; token response `scope` is normalized from either string or legacy `string[]`.                                                                                                                                                                                                                                                                                                                                               |
| **Figma** (`figma.ts`)       | `www.figma.com/oauth` · `api.figma.com/v1/oauth/token` (Basic) · `api.figma.com/v1/oauth/refresh` (Basic) · `api.figma.com/v1/me`                                                                               | S256                | Access 90 d; **non-rotating reusable** refresh token (invalidates prior access token)                                      | **Unsupported** (no public OAuth revocation API)                                   | **30-second authorization code expiry!** Legacy broad scopes (`files:read`, `file_read`) were removed and are rejected; use granular scopes (`current_user:read`, `file_content:read`, etc.). Token response omits `scope` (`scopesVerifiedByProvider: false`). Cross-checks `/v1/me.id === user_id_string`. No callback is sent if the user clicks Reject. Disconnect deletes local tokens and returns `remoteRevocation: 'unsupported'` + `manualRevocationUrl`. |

---

## 4. Environment Variables

> Add the variables below to the deployment secrets manager (never prefix secrets with `NEXT_PUBLIC_`). `.env.example` documents the production callback and server-only credential requirements.

### Required Core Variables

| Variable                                       | Visibility                        | Format / Description                                                                                                                                 |
| ---------------------------------------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NEXT_PUBLIC_SUPABASE_URL` (or `SUPABASE_URL`) | Server / URL                      | Supabase project URL for Auth JWT verification and PostgREST RPC storage                                                                             |
| `SUPABASE_SERVICE_ROLE_KEY`                    | **Server-only**                   | Service-role key (`getAuthedUser` + `kavora_plugin_*` RPCs)                                                                                          |
| `KAVORA_PLUGIN_ENCRYPTION_KEY`                 | **Server-only**                   | 32-byte key (64 hex chars or 43–44 base64/base64url chars). Generate with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `KAVORA_PLUGIN_OAUTH_BASE_URL`                 | Server-only (recommended in prod) | Canonical HTTPS origin (e.g. `https://app.kavora.dev`) used to construct callback URIs                                                               |

### Optional Operational Variables

| Variable                                | Visibility      | Description                                                                                                                |
| --------------------------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `KAVORA_PLUGIN_ENCRYPTION_KEY_PREVIOUS` | **Server-only** | Comma-separated previous 32-byte keys for zero-downtime decryption during rotation                                         |
| `KAVORA_PLUGIN_GITHUB_APP_TYPE`         | Server-only     | `github_app` (default) or `oauth_app`                                                                                      |
| `KAVORA_SERVER_PROVIDERS`               | Server-only     | Existing kill switch; set to `off` to block outbound provider OAuth/refresh/verify calls (`503 SERVER_PROVIDERS_DISABLED`) |

### Per-Provider OAuth App Credentials (set only for providers you enable)

| Provider | Client ID                          | Client Secret (Server-only)            | Optional Redirect Override            |
| -------- | ---------------------------------- | -------------------------------------- | ------------------------------------- |
| GitHub   | `KAVORA_PLUGIN_GITHUB_CLIENT_ID`   | `KAVORA_PLUGIN_GITHUB_CLIENT_SECRET`   | `KAVORA_PLUGIN_GITHUB_REDIRECT_URI`   |
| Supabase | `KAVORA_PLUGIN_SUPABASE_CLIENT_ID` | `KAVORA_PLUGIN_SUPABASE_CLIENT_SECRET` | `KAVORA_PLUGIN_SUPABASE_REDIRECT_URI` |
| Vercel   | `KAVORA_PLUGIN_VERCEL_CLIENT_ID`   | `KAVORA_PLUGIN_VERCEL_CLIENT_SECRET`   | `KAVORA_PLUGIN_VERCEL_REDIRECT_URI`   |
| Linear   | `KAVORA_PLUGIN_LINEAR_CLIENT_ID`   | `KAVORA_PLUGIN_LINEAR_CLIENT_SECRET`   | `KAVORA_PLUGIN_LINEAR_REDIRECT_URI`   |
| Figma    | `KAVORA_PLUGIN_FIGMA_CLIENT_ID`    | `KAVORA_PLUGIN_FIGMA_CLIENT_SECRET`    | `KAVORA_PLUGIN_FIGMA_REDIRECT_URI`    |

For GitHub, `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` are accepted as fallback aliases when the canonical `KAVORA_PLUGIN_GITHUB_*` values are blank. The prefixed names take precedence. Vercel and Supabase also support their documented unprefixed aliases (see `.env.example`). All client-secret variables are server-only. With `KAVORA_PLUGIN_OAUTH_BASE_URL=https://kavora-lyart.vercel.app`, the exact GitHub callback is `https://kavora-lyart.vercel.app/api/tools?action=plugin.connection.callback&provider=github`.

---

## 4.1 Connection Modes (OAuth vs. Personal Access Token vs. Disabled)

Each provider descriptor reports `connectionMode` (`oauth` | `pat` | `unavailable`) and
`implemented`, and the marketplace renders the matching action:

| Provider                | Mode    | What the user sees                                                          |
| ----------------------- | ------- | --------------------------------------------------------------------------- |
| GitHub                  | `oauth` | `Connect` starts the OAuth redirect                                         |
| Supabase                | `pat`   | `Connect with token` opens an inline access-token modal                     |
| Vercel / Linear / Figma | `oauth` | `Connect` when credentials exist, otherwise a disabled `Coming soon` button |

The Supabase token is collected in a modal, verified against
`GET https://api.supabase.com/v1/organizations` (or `/v1/projects` for scoped tokens)
before storage, then encrypted with the **same** AES-256-GCM envelope, key, and token AAD
used for OAuth access tokens and written by `kavora_upsert_plugin_connection`. It is
accepted only in a same-origin POST body (`action: "plugin.connection.pat"`), never in a
URL, and is never echoed back. PAT connections store no refresh token, so `canRefresh` is
`false` and `plugin.connection.refresh` answers `REFRESH_UNSUPPORTED`.

A provider is disabled (a real `disabled` button plus a tooltip) when its OAuth client
credentials are missing from the deployment or when its adapter is marked
`implemented: false`; the server mirrors this with `503 PROVIDER_NOT_CONFIGURED` /
`503 PROVIDER_NOT_IMPLEMENTED`. Configuring and restarting enables the button — all four
OAuth providers share the one registered callback route.

---

## 5. Key Rotation Runbook (`KAVORA_PLUGIN_ENCRYPTION_KEY`)

1. Generate a new 32-byte key (`openssl rand -hex 32`).
2. Append the current `KAVORA_PLUGIN_ENCRYPTION_KEY` to `KAVORA_PLUGIN_ENCRYPTION_KEY_PREVIOUS` (comma-separated).
3. Set `KAVORA_PLUGIN_ENCRYPTION_KEY` to the new key and deploy.
   - New connections, PKCE verifiers, and refreshed tokens are immediately encrypted with the new primary key (`keyId` updates automatically).
   - Existing tokens encrypted with the old key continue to decrypt transparently (`decryptSecret` returns `needsReencryption: true`).
4. Reads alone do not re-encrypt tokens. Refresh/reconnect through the service; PAT and non-expiring credentials may need deliberate owner reconnection. Keep retired keys until all connection ciphertext is migrated, pending PKCE states (10-minute TTL) and in-flight/deployment overlap have expired, and backups have a matching secure recovery keyring. Inspect key IDs/counts only, never token values. See the [complete rotation/recovery procedure](../PRODUCTION_RUNBOOK.md#4-oauth-origin-and-encryption-operations) before retirement.

---

## 6. Runtime Integration Guide (tool execution)

Import exclusively in server-side runtime code from `@/server/plugins/connections`:

```ts
import {
  getPluginConnectionService,
  requireVerifiedPluginUser,
} from '@/server/plugins/connections';

// 1. Resolve verified user (never pass guest kavora_owner cookie IDs).
const user = await requireVerifiedPluginUser(request);

// 2. Acquire a ready-to-use plaintext access token (never log or return to model/browser).
const service = getPluginConnectionService();
const cred = await service.getUsableProviderCredential({
  ownerId: user.id,
  provider: 'github',
  requiredScopes: [], // optional: enforced with 403 INSUFFICIENT_SCOPE
  signal: request.signal,
});

// 3. Call the upstream provider API with Authorization: Bearer ${cred.accessToken}.
//    If upstream responds HTTP 401, attempt a single managed recovery:
const recovery = await service.reportProviderUnauthorized({
  ownerId: user.id,
  provider: 'github',
  connectionId: cred.connectionId,
  signal: request.signal,
});
if (recovery.recovered && recovery.credential) {
  // Retry the provider call once with recovery.credential.accessToken
}
```

> **Workspace auth UI**: Kavora keeps anonymous workspace storage (`localStorage` + signed `kavora_owner` cookie) for guest chat, and adds a verified-account flow for plugin connections at `/sign-in` (also reachable from Settings > Profile). Sign-in, sign-up, and sign-out call Supabase Auth over REST with the publishable `NEXT_PUBLIC_SUPABASE_ANON_KEY`; the session lives in `localStorage` (`sb-<project-ref>-auth-token`) and is shared by settings sync and the plugins client through `src/features/auth/supabase-session.ts`, which refreshes before expiry and never returns an expired token.
>
> Connection actions still fail closed without a verified JWT: `401 UNAUTHENTICATED` for guests / expired or revoked sessions, `503 AUTH_UNAVAILABLE` when Supabase Auth verification or the service-role key is unconfigured. The Plugins marketplace turns `401`/`403` into a sign-in call to action (`/sign-in?next=%2Fplugins`) and never treats the guest cookie as a verified identity.
>
> Deployment requirement: set both `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` in the browser build. `/api/health` reports `subsystems.verifiedAccounts` and the `SUPABASE_AUTH_*` warning codes when they are missing; guest chat is unaffected.

---

## 7. File Inventory

- `supabase/migrations/20261206120000_plugin_connections.sql` — Original additive schema, forced RLS, service-only grants, 7 RPCs; runtime-safety/tool-audit follow-ups are required.
- `supabase/operations/` — Separate read-only preflight and operator-approved validation/maintenance, never automatic deletion during deploy.
- `src/server/plugins/connections/{types,errors,crypto,auth,redirect,store,service,index}.ts` — Core encryption, auth gate, redirect validator, PostgREST RPC store, and orchestrator service.
- `src/server/plugins/providers/{http,github,supabase,vercel,linear,figma,registry}.ts` — Hardened HTTPS transport, 5 official OAuth 2.0 provider adapters, and descriptor registry.
- `src/app/api/tools/route.ts` — Extended with discriminated plugin connection actions while preserving all legacy tool contracts.
- `tests/plugins-connections/{helpers,crypto.test,migration-security.test,providers.test,service-isolation.test,tools-route.test,store.test}.ts` — Security and regression test suites (zero real credentials).
- `docs/plugins/CONNECTION-API.md` — Early-committed frontend/API contract checkpoint.
- `docs/plugins/CONNECTIONS.md` — This connection guide.
- `tests/db/`, `vitest.db.config.ts`, `docs/TESTING.md` — Real PostgreSQL migration/role/RPC/concurrent OAuth tests and their limitations.
- `docs/PRODUCTION_RUNBOOK.md` — Deployment ordering, history reconciliation, health, key/backup recovery.
