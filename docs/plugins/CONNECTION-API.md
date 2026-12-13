# Kavora Plugin Connection API Contract

> **Status:** Published Checkpoint Contract (secure plugin connections)
> **Endpoint:** `/api/tools` (existing App Router route — zero new routes under `src/app/api/**`)
> **Branch note:** Session branch `arena/0d7924e0-kavora` (branched from `main` at `3b23dda`). The shared plugin contract files (`src/features/plugins/contracts.ts`, `src/server/plugins/contracts.ts`) were not present on `main` when this checkpoint was written; canonical TypeScript definitions live in `src/server/plugins/connections/types.ts` and are designed for direct alignment once `feat/plugins-orchestrator` lands.

---

## 1. Endpoint & Legacy Preservation

Per `AGENTS.md` rule 1, **no new files or endpoints may be created under `src/app/api/**`**. All plugin connection operations are routed through the existing `/api/tools` endpoint using a strict, discriminated `action` parameter:

| Method | Condition                                                        | Behavior                                                                                                                           |
| ------ | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | No `action` param (and no OAuth callback `state`+`code`/`error`) | **Legacy** tool listing (`{ status: "ok", count, tools }`)                                                                         |
| `GET`  | `action=plugin.connections.list`                                 | List verified user's connections and provider metadata                                                                             |
| `GET`  | `action=plugin.connection.callback`                              | OAuth 2.0 authorization code callback handler                                                                                      |
| `GET`  | No `action`, has `state` and (`code` or `error`)                 | Query-param-free OAuth callback (accepted **only** if exact server-stored `redirect_uri` for that `state` is `<origin>/api/tools`) |
| `POST` | JSON body without `action` field                                 | **Legacy** server tool execution (`{ tool, input }`)                                                                               |
| `POST` | JSON body with `action: "plugin.connection.start"`               | Start OAuth 2.0 (+ PKCE S256) authorization flow                                                                                   |
| `POST` | JSON body with `action: "plugin.connection.pat"`                 | Connect a Personal Access Token provider (Supabase)                                                                                |
| `POST` | JSON body with `action: "plugin.connection.disconnect"`          | Revoke (when supported) and delete a connection                                                                                    |
| `POST` | JSON body with `action: "plugin.connection.status"`              | Inspect status & reconnection state (optional live check)                                                                          |
| `POST` | JSON body with `action: "plugin.connection.refresh"`             | Force server-side token refresh using stored refresh token                                                                         |

All responses carry `Cache-Control: no-store`. OAuth callback responses additionally carry `Referrer-Policy: no-referrer` and `X-Content-Type-Options: nosniff`.

All `POST` requests enforce:

- Same-origin guard (`Origin` must match deployment origin or `KAVORA_TRUSTED_ORIGINS`; in production, origin-less requests are rejected unless `KAVORA_ALLOW_NO_ORIGIN=true`).
- Bounded JSON body (`128,000` bytes max, HTTP `413` before parsing).
- Strict schema validation (unknown object keys are rejected with HTTP `400 VALIDATION_ERROR`).
- Per-IP and per-verified-owner rate limiting (`429 RATE_LIMITED`, or `503 RATE_LIMIT_BACKEND_UNAVAILABLE` under fail-closed production policy).

---

## 2. Authentication Requirements

Persistent third-party OAuth connections **must belong to a verified account identity** resolved server-side via Supabase Auth (`GET /auth/v1/user` using `SUPABASE_SERVICE_ROLE_KEY`).

- **Header:** `Authorization: Bearer <supabase-access-token>` (required on `list`, `start`, `disconnect`, `status`, and `refresh`).
- **Anonymous guest cookies (`kavora_owner`) are NEVER accepted** as verified user accounts. Requests carrying only `kavora_owner` fail closed with `401 UNAUTHENTICATED`.
- **Unconfigured auth deployment:** If `SUPABASE_URL`/`NEXT_PUBLIC_SUPABASE_URL` or `SUPABASE_SERVICE_ROLE_KEY` is missing, every plugin connection endpoint fails closed with `503 AUTH_UNAVAILABLE`.
- **OAuth callback browser binding (`kavora_plugin_oauth`):**
  - `POST plugin.connection.start` sets a short-lived single-flow cookie:
    `kavora_plugin_oauth=<opaque-token>; Path=/api/tools; HttpOnly; Secure; SameSite=Lax; Max-Age=600`
  - Because top-level browser OAuth redirects do not attach `Authorization` headers, `GET plugin.connection.callback` validates the SHA-256 hash of `kavora_plugin_oauth` against the server-stored `browser_binding_hash` atomically while consuming the single-use `state`.
  - If `GET plugin.connection.callback` **also** includes an `Authorization: Bearer <token>` header, the verified user ID must match `state.ownerId`; otherwise the server responds with `403 ACCOUNT_MISMATCH`.
  - Every callback response (success or failure) clears `kavora_plugin_oauth` (`Max-Age=0`).

---

## 3. Shared Data Types

### `PluginProviderId`

```ts
type PluginProviderId = 'github' | 'supabase' | 'vercel' | 'linear' | 'figma';
```

### `PluginConnectionStatus`

```ts
type PluginConnectionStatus =
  'connected' | 'expired' | 'needs_reauth' | 'revoked' | 'disconnected' | 'error';
```

### `RemoteRevocationOutcome`

```ts
type RemoteRevocationOutcome = 'revoked' | 'already_revoked' | 'failed' | 'skipped' | 'unsupported';
```

### `PublicPluginConnection`

Credentials (`access_token`, `refresh_token`, encrypted envelopes, IVs, auth tags, PKCE verifiers, OAuth `state`, and `client_secret`) are **never** included in any response or error payload.

```ts
interface PublicPluginAccount {
  id: string;
  label: string | null;
  email: string | null;
  metadata: Record<string, unknown>; // non-secret only (e.g. organizationSlug, projectRefs, appType)
}

interface PublicPluginConnection {
  id: string; // UUID
  provider: PluginProviderId;
  status: PluginConnectionStatus;
  account: PublicPluginAccount;
  scopes: string[];
  scopesVerifiedByProvider: boolean;
  expiresAt: string | null; // ISO-8601 UTC timestamp, or null for non-expiring grants
  expiresInSeconds: number | null; // computed at response time; 0 if expired
  refreshTokenExpiresAt: string | null;
  canRefresh: boolean; // true only when an encrypted refresh token is stored
  requiresReauth: boolean; // true when status is expired (without refresh), needs_reauth, revoked, disconnected, or error
  lastErrorCode: PluginConnectionErrorCode | null;
  connectedAt: string; // ISO-8601 UTC
  lastRefreshedAt: string | null;
  lastVerifiedAt: string | null;
  updatedAt: string;
}
```

### `PluginProviderDescriptor`

Providers do **not** share identical authentication, scope, expiry, or revocation capabilities. UI code must render capability cues strictly from this descriptor:

```ts
interface PluginProviderDescriptor {
  id: PluginProviderId;
  displayName: string;
  configured: boolean; // true only when server client ID + client secret env vars are present
  authFlow: 'oauth2_authorization_code';
  appModel: string; // e.g. 'github_app' | 'oauth_app' | 'management_oauth_app' | 'oidc_oauth_app' | 'oauth2_app'
  pkceSupported: boolean;
  pkceRequired: boolean;
  pkceMethod: 'S256';
  scopeModel:
    'oauth_scopes' | 'app_permissions_only' | 'app_configured_scopes' | 'oidc_plus_app_permissions';
  defaultScopes: string[];
  allowedScopes: string[];
  refreshSupported: boolean;
  refreshTokenRotates: boolean;
  remoteRevocationSupported: boolean;
  remoteRevocationStability: 'stable' | 'experimental' | 'unsupported';
  manualRevocationUrl: string;
  authorizationCodeTtlSeconds: number | null; // e.g. 30 for Figma
  defaultAccessTokenTtlSeconds: number | null;
  notes: string;
}
```

### `PluginErrorEnvelope`

```ts
interface PluginErrorEnvelope {
  ok: false;
  action: string;
  error: {
    code: PluginConnectionErrorCode;
    message: string; // sanitized, credential-free message safe for UI display
    provider?: PluginProviderId;
    requiresReauth?: boolean;
    details?: Array<{ path: string; code: string; message: string }>;
  };
}
```

---

## 4. Operations

### 4.1 List Connections

**Request**

```http
GET /api/tools?action=plugin.connections.list
Authorization: Bearer <supabase-access-token>
```

Optional query parameter:

- `provider`: one of `github | supabase | vercel | linear | figma` (filters `providers` and `connections`).

**Response (`200 OK`)**

```json
{
  "ok": true,
  "action": "plugin.connections.list",
  "ownerId": "11111111-2222-4333-8444-555555555555",
  "readiness": {
    "authConfigured": true,
    "persistenceConfigured": true,
    "encryptionConfigured": true,
    "serverProvidersEnabled": true
  },
  "providers": [
    {
      "id": "github",
      "displayName": "GitHub",
      "configured": true,
      "authFlow": "oauth2_authorization_code",
      "appModel": "github_app",
      "pkceSupported": true,
      "pkceRequired": false,
      "pkceMethod": "S256",
      "scopeModel": "app_permissions_only",
      "defaultScopes": ["offline_access"],
      "allowedScopes": ["offline_access"],
      "refreshSupported": true,
      "refreshTokenRotates": true,
      "remoteRevocationSupported": true,
      "remoteRevocationStability": "stable",
      "manualRevocationUrl": "https://github.com/settings/apps/authorizations",
      "authorizationCodeTtlSeconds": 600,
      "defaultAccessTokenTtlSeconds": 28800,
      "notes": "GitHub App permissions are configured on the App itself. Only offline_access is supported as an OAuth scope parameter."
    }
  ],
  "connections": []
}
```

**Notes:**

- When `persistenceConfigured` is `false` in the database layer, fails closed with `503 PERSISTENCE_UNAVAILABLE`.
- A provider is **never** reported as `connected` until the OAuth callback succeeds, identity is verified, and encrypted tokens are persisted atomically.
- If a stored connection's `expiresAt` has already passed at read time and `status` is still `connected`, the projected `status` reports `'expired'` (with `requiresReauth: !canRefresh`) without leaking tokens.

---

### 4.2 Start Connection

**Request**

```http
POST /api/tools
Origin: https://your-kavora-origin.example
Authorization: Bearer <supabase-access-token>
Content-Type: application/json
```

```json
{
  "action": "plugin.connection.start",
  "provider": "figma",
  "scopes": ["current_user:read", "file_metadata:read", "file_content:read"],
  "redirectUri": "https://your-kavora-origin.example/api/tools?action=plugin.connection.callback&provider=figma",
  "returnTo": "/settings",
  "options": {
    "organizationSlug": "optional-supabase-org-slug",
    "projectRef": "optional-supabase-project-ref",
    "prompt": "consent"
  }
}
```

**Field validation (strict — unknown keys rejected):**

- `action`: literal `"plugin.connection.start"` (required).
- `provider`: `PluginProviderId` (required).
- `scopes`: optional `string[]` (max 32 items, each non-empty, max 128 chars). Must be a subset of the provider's allowlist (e.g., Figma rejects deprecated `files:read`/`file_read`; GitHub App mode rejects non-`offline_access` scopes; Supabase rejects non-empty overrides unless valid Management API scopes, noting Supabase configures scopes on the app itself).
- `redirectUri`: optional `string` (max 1024 chars). If provided, **must match byte-for-byte** the server's authoritative redirect URI for this provider; otherwise rejected with `400 INVALID_REDIRECT_URI`.
- `returnTo`: optional `string` (max 256 chars, default `"/"`). Must be a strict same-origin relative path matching `^\/(?!\/)` with no backslashes or control characters. Absolute URLs, protocol-relative URLs (`//evil.com`), and `javascript:` URIs are rejected with `400 INVALID_REDIRECT_URI`.
- `options`: optional strict object:
  - `organizationSlug`: optional `string` (Supabase only; mutually exclusive with `projectRef`).
  - `projectRef`: optional `string` (Supabase only; mutually exclusive with `organizationSlug`).
  - `prompt`: optional `"consent" | "login"` (Vercel only).

**Response (`200 OK`)**

- Sets header: `Set-Cookie: kavora_plugin_oauth=<token>; Path=/api/tools; HttpOnly; Secure; SameSite=Lax; Max-Age=600`
- Sets header: `Cache-Control: no-store`

```json
{
  "ok": true,
  "action": "plugin.connection.start",
  "provider": "figma",
  "authorizationUrl": "https://www.figma.com/oauth?client_id=...&redirect_uri=...&response_type=code&scope=current_user%3Aread+file_metadata%3Aread+file_content%3Aread&state=...&code_challenge=...&code_challenge_method=S256",
  "redirectUri": "https://your-kavora-origin.example/api/tools?action=plugin.connection.callback&provider=figma",
  "scopes": ["current_user:read", "file_metadata:read", "file_content:read"],
  "pkceMethod": "S256",
  "expiresAt": "2026-12-06T12:10:00.000Z",
  "authorizationCodeTtlSeconds": 30
}
```

> **UI guidance:** Navigate the top-level browser window (not an embedded WebView — Figma explicitly forbids WebViews) to `authorizationUrl`. Never construct the OAuth URL client-side.

---

### 4.3 Callback Outcome

**Incoming provider redirect**

```http
GET /api/tools?action=plugin.connection.callback&provider=github&code=<auth-code>&state=<csprng-state>
Cookie: kavora_plugin_oauth=<opaque-token>
```

Or user cancellation / provider error:

```http
GET /api/tools?action=plugin.connection.callback&provider=github&error=access_denied&state=<csprng-state>
Cookie: kavora_plugin_oauth=<opaque-token>
```

**Security checks executed in order:**

1. Rate limit (`toolsRateLimiter`).
2. Read & clear `kavora_plugin_oauth` cookie on the outgoing response.
3. Validate `state` syntax and presence of `kavora_plugin_oauth` cookie (`400 INVALID_OAUTH_STATE`).
4. Atomically consume single-use state via `kavora_consume_plugin_oauth_state(stateHash, browserBindingHash)` (Postgres `FOR UPDATE` row lock):
   - Unknown state -> `400 INVALID_OAUTH_STATE`
   - Wrong browser cookie -> `400 INVALID_OAUTH_STATE`
   - Already consumed -> `409 OAUTH_STATE_REPLAYED`
   - Past `expires_at` -> `400 OAUTH_STATE_EXPIRED`
5. If `Authorization: Bearer <token>` header is present, verify via `getAuthedUser` and confirm `user.id === state.ownerId` (`403 ACCOUNT_MISMATCH`).
6. Validate optional `provider` query parameter matches `state.provider` (`400 PROVIDER_MISMATCH`).
7. Validate optional `iss` query parameter (RFC 9207) matches provider's expected issuer when defined (`400 PROVIDER_MISMATCH`).
8. Reconstruct incoming callback URL (excluding standard provider-appended params) and require **exact equality** against `state.redirectUri` (`400 INVALID_REDIRECT_URI`).
9. If provider returned `error`, fail with `400 PROVIDER_AUTH_DENIED` (never reflecting raw `error_description`).
10. Require non-empty `code` (`400 INVALID_CALLBACK`).
11. Exchange `code` + decrypted PKCE `code_verifier` + exact `redirect_uri` with the provider token endpoint.
12. Validate token shape and required scopes (`400 INSUFFICIENT_SCOPE`).
13. Verify provider account identity via live authenticated provider API call (`502 IDENTITY_VERIFICATION_FAILED`).
14. Encrypt `access_token` (and `refresh_token` if issued) with AES-256-GCM + contextual AAD (`ownerId` + `provider` + token kind).
15. Persist connection + audit event atomically via `kavora_upsert_plugin_connection`.

**Browser Redirect Mode (default when `Accept` does not exclusively request `application/json`):**

- **Success:** `302 Found` with `Location: <returnTo>?plugin_oauth=connected&provider=<provider>&connectionId=<uuid>`
- **Failure:** `302 Found` with `Location: <returnTo>?plugin_oauth=error&error=<ERROR_CODE>` (plus `&provider=<provider>` when safely known; `<returnTo>` falls back to `"/"` if state could not be validated).
- Headers: `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Set-Cookie: kavora_plugin_oauth=; Path=/api/tools; HttpOnly; Secure; SameSite=Lax; Max-Age=0`.

**JSON Mode (when `Accept` includes `application/json` and does NOT include `text/html`):**

- **Success (`200 OK`):**

```json
{
  "ok": true,
  "action": "plugin.connection.callback",
  "outcome": "connected",
  "provider": "github",
  "returnTo": "/settings",
  "connection": { "...PublicPluginConnection..." }
}
```

- **Failure (`4xx`/`5xx`):** `PluginErrorEnvelope` with `action: "plugin.connection.callback"`.

---

### 4.4 Disconnect

**Request**

```http
POST /api/tools
Origin: https://your-kavora-origin.example
Authorization: Bearer <supabase-access-token>
Content-Type: application/json
```

```json
{
  "action": "plugin.connection.disconnect",
  "provider": "linear",
  "connectionId": "optional-uuid",
  "revokeRemote": true
}
```

- `revokeRemote` defaults to `true`.
- If `connectionId` is supplied, it must belong to the authenticated `ownerId` and `provider`; another user's `connectionId` returns `404 CONNECTION_NOT_FOUND`.
- Local encrypted credentials and pending OAuth states are **always** deleted atomically even if remote revocation fails or is unsupported (so a provider outage cannot trap stale credentials in Kavora).

**Response (`200 OK`)**

```json
{
  "ok": true,
  "action": "plugin.connection.disconnect",
  "provider": "linear",
  "connectionId": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  "disconnected": true,
  "remoteRevocation": "revoked",
  "manualRevocationUrl": "https://linear.app/settings/account/security"
}
```

For **Figma** (no public OAuth revocation endpoint), `remoteRevocation` is `"unsupported"` and the UI should link the user to `manualRevocationUrl` (`https://www.figma.com/settings`) if they also want to revoke the grant in Figma.

---

### 4.5 Reconnection Status & Verification

**Request**

```http
POST /api/tools
Origin: https://your-kavora-origin.example
Authorization: Bearer <supabase-access-token>
Content-Type: application/json
```

```json
{
  "action": "plugin.connection.status",
  "provider": "vercel",
  "connectionId": "optional-uuid",
  "verifyUpstream": false
}
```

**Response (`200 OK`) — Not connected**

```json
{
  "ok": true,
  "action": "plugin.connection.status",
  "provider": "vercel",
  "connected": false,
  "status": "not_connected",
  "reconnection": {
    "required": true,
    "reason": "not_connected",
    "canRefresh": false,
    "recommendedAction": "connect"
  },
  "connection": null
}
```

**Response (`200 OK`) — Existing connection**

```json
{
  "ok": true,
  "action": "plugin.connection.status",
  "provider": "vercel",
  "connected": true,
  "status": "connected",
  "reconnection": {
    "required": false,
    "reason": null,
    "canRefresh": true,
    "recommendedAction": "none"
  },
  "connection": { "...PublicPluginConnection..." }
}
```

**`recommendedAction` mapping:**

| Stored / Observed Status | `canRefresh`  | `connected` | `reconnection.required` | `recommendedAction` |
| ------------------------ | ------------- | ----------- | ----------------------- | ------------------- |
| No row                   | `false`       | `false`     | `true`                  | `"connect"`         |
| `connected` (unexpired)  | `true\|false` | `true`      | `false`                 | `"none"`            |
| `expired`                | `true`        | `false`     | `false`                 | `"refresh"`         |
| `expired`                | `false`       | `false`     | `true`                  | `"reconnect"`       |
| `needs_reauth`           | `false`       | `false`     | `true`                  | `"reconnect"`       |
| `revoked`                | `false`       | `false`     | `true`                  | `"reconnect"`       |
| `disconnected`           | `false`       | `false`     | `true`                  | `"connect"`         |
| `error`                  | `true\|false` | `false`     | `true`                  | `"reconnect"`       |

When `verifyUpstream: true`, the server verifies the token live against the provider's identity endpoint (attempting an automatic refresh first if expired and refreshable). If the provider reports `401 Unauthorized`, the connection transitions atomically to `status: "revoked"`, stale tokens are cleared, and `recommendedAction` becomes `"reconnect"`.

---

### 4.6 Force Token Refresh

**Request**

```http
POST /api/tools
Origin: https://your-kavora-origin.example
Authorization: Bearer <supabase-access-token>
Content-Type: application/json
```

```json
{
  "action": "plugin.connection.refresh",
  "provider": "vercel",
  "connectionId": "optional-uuid"
}
```

**Response (`200 OK`)**

```json
{
  "ok": true,
  "action": "plugin.connection.refresh",
  "provider": "vercel",
  "refreshed": true,
  "connection": { "...PublicPluginConnection..." }
}
```

If the provider rejects the refresh token (`invalid_grant`, `bad_refresh_token`, or `401`), the server atomically wipes stale credentials, transitions the connection to `status: "needs_reauth"` (or `"revoked"`), and responds with `401 RECONNECTION_REQUIRED` (`requiresReauth: true`).

---

### 4.7 Personal Access Token Connection (Supabase)

Supabase is connected with a **Personal Access Token**, not an OAuth redirect. The
marketplace collects it in an inline modal and POSTs it here; it is never placed in a URL.

```json
{
  "action": "plugin.connection.pat",
  "provider": "supabase",
  "accessToken": "sbp_..."
}
```

Response (`200`):

```json
{
  "ok": true,
  "action": "plugin.connection.pat",
  "provider": "supabase",
  "connection": { "...": "PublicPluginConnection (no token, no ciphertext)" }
}
```

Guarantees:

- The token is validated (`20–512` chars, no whitespace/control characters) and **verified
  live** against `GET https://api.supabase.com/v1/organizations` (falling back to
  `/v1/projects` for scoped tokens) _before_ anything is written. A rejected token returns
  `401 CONNECTION_REVOKED` and stores nothing.
- It is encrypted with the same AES-256-GCM key/envelope and AAD
  (`kavora:plugin:v1:access_token:<owner>:supabase`) used for OAuth tokens, and written
  through `kavora_upsert_plugin_connection`. Responses never include the token or ciphertext.
- A PAT connection stores no refresh token: `canRefresh` is `false` and
  `plugin.connection.refresh` answers `400 REFRESH_UNSUPPORTED`.
- `plugin.connection.start` with `provider: "supabase"` answers `400 VALIDATION_ERROR`,
  because there is no redirect flow to start.

### 4.8 Provider Modes (`connectionMode`) and Disabled Providers

`plugin.connections.list` describes each provider with two extra fields:

| Field            | Values                            | Meaning                                                          |
| ---------------- | --------------------------------- | ---------------------------------------------------------------- |
| `connectionMode` | `oauth` \| `pat` \| `unavailable` | Which Connect flow the UI must use                               |
| `implemented`    | boolean                           | `false` when the adapter has no complete backend yet             |
| `configured`     | boolean                           | Whether this deployment has the provider's OAuth app credentials |

The marketplace only enables a `Connect` action when the provider's mode is usable on this
deployment. Otherwise the action is a real `disabled` button labelled **Coming soon** with
the reason in a tooltip ("OAuth credentials for X are not configured on this deployment."),
so a click can never silently do nothing.

`plugin.connection.start` enforces the same rules server-side:

- `503 PROVIDER_NOT_CONFIGURED` — OAuth provider without client credentials.
- `503 PROVIDER_NOT_IMPLEMENTED` — adapter explicitly marked as not implemented.
- `400 VALIDATION_ERROR` — Supabase OAuth start (use the PAT action instead).

GitHub, Vercel, Linear and Figma all share the single registered callback route
`/api/tools?action=plugin.connection.callback&provider=<id>`; configuring a provider's
client credentials is all that is needed to enable its button.

## 5. Error States Reference

| Error Code                       | HTTP Status | `requiresReauth` | Meaning                                                                                                           |
| -------------------------------- | ----------- | ---------------- | ----------------------------------------------------------------------------------------------------------------- |
| `AUTH_UNAVAILABLE`               | `503`       | —                | Account authentication (Supabase Auth verification) is not configured on this deployment.                         |
| `UNAUTHENTICATED`                | `401`       | —                | Missing/invalid verified Bearer token, or guest `kavora_owner` cookie only.                                       |
| `ACCOUNT_MISMATCH`               | `403`       | —                | Callback `Authorization` user ID does not match the user who started the OAuth flow.                              |
| `CROSS_ORIGIN_REJECTED`          | `403`       | —                | Cross-site `POST` rejected by same-origin guard.                                                                  |
| `PERSISTENCE_UNAVAILABLE`        | `503`       | —                | Supabase server persistence is unconfigured or unreachable.                                                       |
| `ENCRYPTION_UNAVAILABLE`         | `503`       | —                | `KAVORA_PLUGIN_ENCRYPTION_KEY` is missing, malformed, or exposed via `NEXT_PUBLIC_*`.                             |
| `SERVER_PROVIDERS_DISABLED`      | `503`       | —                | `KAVORA_SERVER_PROVIDERS=off` kill switch is active.                                                              |
| `PROVIDER_NOT_CONFIGURED`        | `503`       | —                | OAuth client ID / client secret env vars are not set for the requested provider.                                  |
| `RATE_LIMITED`                   | `429`       | —                | Per-IP or per-owner request quota exceeded (`Retry-After` header included).                                       |
| `RATE_LIMIT_BACKEND_UNAVAILABLE` | `503`       | —                | Fail-closed distributed rate-limit backend is unreachable.                                                        |
| `PAYLOAD_TOO_LARGE`              | `413`       | —                | Request body exceeds `128,000` bytes.                                                                             |
| `INVALID_JSON`                   | `400`       | —                | Request body is not valid JSON.                                                                                   |
| `INVALID_ACTION`                 | `400`       | —                | Unknown or malformed `action` discriminator.                                                                      |
| `VALIDATION_ERROR`               | `400`       | —                | Schema validation failed (includes safe field `details`).                                                         |
| `INVALID_SCOPE`                  | `400`       | —                | Requested scope is unsupported or deprecated for the provider.                                                    |
| `INSUFFICIENT_SCOPE`             | `400`       | `true`           | Provider granted fewer scopes than required.                                                                      |
| `INVALID_REDIRECT_URI`           | `400`       | —                | `redirectUri` mismatch or unsafe/external `returnTo` path.                                                        |
| `INVALID_OAUTH_STATE`            | `400`       | —                | Missing, malformed, unknown, or cookie-mismatched OAuth `state`.                                                  |
| `OAUTH_STATE_EXPIRED`            | `400`       | —                | Single-use OAuth `state` expired before callback completed.                                                       |
| `OAUTH_STATE_REPLAYED`           | `409`       | —                | OAuth `state` was already consumed (replay detected).                                                             |
| `OAUTH_STATE_QUOTA_EXCEEDED`     | `429`       | —                | Too many concurrent pending OAuth flows for this account.                                                         |
| `PROVIDER_MISMATCH`              | `400`       | —                | Callback `provider` or RFC 9207 `iss` does not match stored state.                                                |
| `INVALID_CALLBACK`               | `400`       | —                | Callback missing required `code` parameter.                                                                       |
| `PROVIDER_AUTH_DENIED`           | `400`       | —                | User denied consent or provider returned an authorization error.                                                  |
| `PROVIDER_CODE_EXPIRED`          | `400`       | —                | Authorization code expired or rejected by provider (note: Figma codes expire in 30s).                             |
| `CONNECTION_NOT_FOUND`           | `404`       | —                | No matching connection for the authenticated user (also returned when referencing another user's `connectionId`). |
| `REFRESH_UNSUPPORTED`            | `400`       | `true`           | Stored connection has no refresh token (or provider does not issue one for this grant).                           |
| `TOKEN_EXPIRED`                  | `401`       | `true`           | Access token expired and cannot be refreshed automatically.                                                       |
| `RECONNECTION_REQUIRED`          | `401`       | `true`           | Refresh token expired/rejected; user must re-authorize via OAuth.                                                 |
| `CONNECTION_REVOKED`             | `401`       | `true`           | Provider authorization was revoked; stale credentials cleared.                                                    |
| `CONCURRENT_MODIFICATION`        | `409`       | —                | Optimistic token rotation conflict; retry once safely.                                                            |
| `PROVIDER_RATE_LIMITED`          | `502`       | —                | Upstream OAuth provider rate-limited Kavora's request.                                                            |
| `IDENTITY_VERIFICATION_FAILED`   | `502`       | —                | Provider identity endpoint failed or returned mismatched/missing account ID.                                      |
| `PROVIDER_UNAVAILABLE`           | `502`       | —                | Upstream provider returned a 5xx error, invalid payload, timeout, or network failure.                             |
| `REQUEST_ABORTED`                | `499`       | —                | Client cancelled the request before completion.                                                                   |
| `INTERNAL_ERROR`                 | `500`       | —                | Unexpected sanitized internal failure.                                                                            |
