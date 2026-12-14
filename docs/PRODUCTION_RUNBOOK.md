# Production operations runbook

This is an **operator procedure**, not deployment automation or authorization to
change a hosted project. Do not apply migrations, change secrets/configuration,
repair history, purge data or restore a production backup without approval for
that target and maintenance window. Repository CI uses synthetic configuration
and disposable PostgreSQL only. See [testing boundaries](TESTING.md).

## 1. Pre-deployment gates and configuration

- Keep the existing Next.js routes and reviewed Postgres RPC transactions; do not
  work around a storage/auth error with plaintext columns, browser grants, RLS
  disablement or `SECURITY DEFINER`.
- Require green typecheck, lint, full default tests, real PostgreSQL integration,
  build and browser checks on the exact PR head, with no merge conflicts.
- Capture the deployed application revision, migration inventory/history, database
  version and a **tested, restorable backup/PITR point**. Preserve the prior app
  artifact. Test recovery in an isolated environment before a production rollout.
- Stage the same ordered SQL and app release in a non-production project. Use
  separate provider registrations/callbacks and keys; never copy production
  credentials into CI or a browser test fixture.
- Read `.env.example` and run `npm run validate:env` in a secure operator shell
  with the target's environment supplied through its secrets manager. It checks
  production configuration offline, emits codes/booleans only and makes no
  requests. It does not validate a token, connectivity or migration installation.
  Do not upload environment files, shell traces or command histories with secrets.

| Feature                    | Configuration / expected degradation                                                                                                                                                                                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Guest owner-scoped storage | Independent random `KAVORA_OWNER_SECRET` (at least 32 characters); Supabase HTTPS URL and server-only `SUPABASE_SERVICE_ROLE_KEY`. Missing critical configuration causes 503/fail-closed persistence. A guest cookie is not a verified account.                                             |
| Browser verified accounts  | `NEXT_PUBLIC_SUPABASE_URL` + public `NEXT_PUBLIC_SUPABASE_ANON_KEY` at **build time**, plus server Auth verification configuration. A server-only URL alone cannot enable browser sign-in.                                                                                                  |
| Plugin connections         | `KAVORA_PLUGIN_ENCRYPTION_KEY` (32 decoded bytes), persistence/Auth, canonical OAuth origin and credentials for enabled providers. Missing/invalid config fails closed. See [provider setup](plugins/CONNECTIONS.md#3-official-provider-matrix--oauth-setup).                               |
| Distributed rate limits    | `UPSTASH_REDIS_REST_URL` + server token. Without working Redis, the default is per-process memory with a warning. `KAVORA_RATE_LIMIT_FAIL_CLOSED=on` deliberately returns 503 on backend failure in production; enable only after verification.                                             |
| Models / search            | Server-only provider keys and optional `TAVILY_SEARCH_API_KEY`. `KAVORA_SERVER_PROVIDERS=off` disables deployment-held model keys/live-token minting and plugin provider operations, **not** client-supplied BYOK or every keyless outbound model path. It is not a global egress firewall. |
| Memory sync                | Both `KAVORA_MEMORY_SERVER_SYNC` and `NEXT_PUBLIC_KAVORA_MEMORY_SERVER_SYNC` opt in. Default off keeps local browser memory working.                                                                                                                                                        |
| KCIE / Autopilot worker    | `AUTOPILOT_WORKER_ENABLED=off`, `KAVORA_KCIE_ENABLED=off`, `KAVORA_KCIE_JUDGE_ENABLED=off` by default. Requires `20261214130000_kcie_continuous_intelligence.sql`, server-only `KAVORA_KCIE_WORKER_SECRET` (`>= 24` chars), canonical HTTPS `KAVORA_APP_BASE_URL`, and explicit per-owner consent before evaluating any answer. See [KCIE](KCIE.md). |

The URL policy is shared by credentialed Supabase callers and readiness. Prefer
`NEXT_PUBLIC_SUPABASE_URL`, otherwise `SUPABASE_URL`; if both are set keep them
identical. HTTPS is required except explicit **local development/test loopback
HTTP**, never a deployed preview/production instance. Userinfo, query strings and
fragments are forbidden in a Supabase base URL. An insecure/malformed preferred
URL is not silently replaced by another URL. Do not bypass this policy to debug a
503; fix configuration instead.

Public Supabase URL/anon keys are intentional browser data; service-role keys,
owner/encryption secrets (including retired keys), provider keys, OAuth client
secrets and Redis tokens are not. Postgres `BYPASSRLS` roles bypass even forced
RLS, so server owner filters and least-privilege ACLs remain essential. The API
compatibility BYOK field is a separate **caller-owned request credential**, not a
way to expose deployment secrets; see [architecture](ARCHITECTURE.md#credential-boundaries-and-byok).

## 2. Safe migration rollout and history reconciliation

Use all tracked `supabase/migrations/*.sql` in unique timestamp/filename order;
never use the old partial README inventory as a deployment plan. The migration
suite replays the entire directory from minimal platform fixtures. Historical
files now bootstrap the previously out-of-history RAG table, tolerate absent
optional helpers/scratchpads, retain legacy data, and defer validation. Historical
edits protect **fresh/partial installs**; they do **not** rerun themselves on an
already-migrated deployment.

Important upgrade files:

- `20261208120001_security_performance_audit_hardening.sql`: non-destructive
  settings FK installation (`NOT VALID`), RLS/index/ACL hardening and optional cron
  setup. Existing orphan settings are counted/noticed, **not deleted**.
- `20261211003000_audit_runtime_safety.sql`: additive upgrade for deployed
  histories. Reasserts FK-if-absent, serializes each owner's OAuth state quota,
  and adds service-only `kavora_transition_plugin_status_if_version`. A late
  rejected refresh grant cannot clear tokens committed by another request.
- `20261211003216_plugin_tool_execution_audit.sql`: idempotent tool-audit columns,
  bounded checks and event types, with no browser grants.
- `20261128000200_rag_purge_legacy.sql`: retained historical **no-op version**.
  Destructive maintenance is outside automatic migrations under
  `supabase/operations/`; ordinary migration replay never purges legacy RAG.
- `20261214130000_kcie_continuous_intelligence.sql`: additive KCIE tables
  (`kavora_kcie_preferences`, `kavora_kcie_evaluations`, `kavora_kcie_candidates`),
  forced RLS with service-role-only RPCs, Autopilot `kcie_scan` / `kcie_evaluate`
  queue extension, and owner-scoped deletion integration in `kavora_delete_owner_data`.
  Apply before enabling `KAVORA_KCIE_ENABLED=on` or `/api/privacy/ai-learning` in
  production; rotate `KAVORA_KCIE_WORKER_SECRET` simultaneously across the web
  app and remote worker container (`Dockerfile.autopilot`).

### Duplicate version fixed: stop and inspect existing installations

The old tree had both an event-index migration and a tool-audit migration named
with version **20261208120000**. Supabase records a timestamp version, not two
independent filenames. The event-index migration keeps that version; the
idempotent tool-audit SQL now has **20261211003216**. **Do not blindly mark either
version applied/reverted or delete history rows.** A SQL Editor/manual install
may have run SQL without recording history at all.

1. Export migration history from the selected database and compare names/recorded
   statements with tracked files. Separately inspect actual schema (index,
   tool-audit columns/event-type checks, FK and RPC definitions), not just a
   checkbox or filename. Keep exports access-controlled: recorded SQL from older
   deployments may contain sensitive material.
2. If the original event-index version exists as intended, keep its history.
   Replaying the new idempotent tool-audit version is expected, even if its columns
   were previously installed manually.
3. If the old version records only tool-audit SQL or the live schema differs,
   stop normal rollout. On a staging clone, reconcile the missing event index and
   the actual applied SQL through a reviewed repair plan. Confirm equivalence
   before any history-only adjustment. Never mark unapplied SQL as applied just
   to make `db push` accept the directory.
4. After approval, reconcile only the reviewed target, rerun inventory/advisors,
   and preview the pending migrations again. Record exactly what changed. This
   repository intentionally provides **no automatic migration repair** command.

CLI behavior is version-sensitive. This work used CLI **3.6.0**; inspect `--help`
before using another version. Version 3 defaults database commands to **local**;
hosted targets need explicit `--remote=<project-ref>` and mutating commands ask
for consent. Use project refs, not credential-bearing URLs, on command lines.
For example, these are operator-only discovery/preview commands, not execution:

```sh
npx supabase@3.6.0 migration list --help
npx supabase@3.6.0 db push --help
npx supabase@3.6.0 migration repair --help
# After target/credentials/authorization are independently verified:
npx supabase@3.6.0 migration list --remote="$APPROVED_PROJECT_REF"
npx supabase@3.6.0 db push --remote="$APPROVED_PROJECT_REF" --dry-run --skip-vault
```

Review the actual dry-run output. An authorized operator then uses the reviewed
migration pipeline, without automatically including roles/seeds or updating
Vault. Never run a production reset, unreviewed `--include-all`, or a historical
file indiscriminately. Apply the additive migration **before** routing traffic
to the new connection service, since it calls the version-checked RPC. Refresh
PostgREST's schema cache through the approved platform mechanism if necessary;
a missing RPC is not permission to split its transaction into separate writes.

## 3. Orphan retention and deferred constraints

### `user_settings`

Run read-only preflight before rollout and before validation:

```sh
psql "$OPERATOR_DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/operations/user_settings_preflight.sql
```

A nonzero `orphan_count` is **not permission to delete data or invent an owner**.
Export/quarantine a protected copy under the data-retention policy; review owner
identity against authoritative account records with the data owner. Obtain
approval for any restore, reassignment or deletion. Do not expose settings JSON
in CI output. Record before/after counts, approver and backup reference.

The `NOT VALID` FK still rejects **new** invalid writes and cascades future
account deletion; it defers checking historical rows. Only after approved
remediation and a zero preflight count, separately execute:

```sh
psql "$OPERATOR_DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/operations/validate_user_settings.sql
```

The script uses 2 s lock / 60 s statement limits and fails atomically if any
orphan remains. Verify `pg_constraint.convalidated` for
`public.user_settings.user_settings_user_id_fkey`. On timeout, inspect blockers
and reschedule; do not disable constraints or silently raise timeouts.

### Legacy RAG documents

Count rows with `owner_id IS NULL OR length(btrim(owner_id)) = 0`. Isolation never
returns or automatically claims these records. They remain protected by private
RLS/grants; the nonempty-owner `NOT VALID` check blocks new invalid writes. The
old purge version is now a no-op and cleanup no longer automatically validates
that check. Existing already-validated constraints remain valid.

If retention-approved deletion is required, back up/export first, confirm owner
isolation is deployed everywhere and use **only** the manual
`supabase/operations/purge_legacy_rag.sql`. It requires the operator session's
`kavora.confirm_legacy_rag_purge` setting to be `on` and has bounded timeouts.
Otherwise it raises without deleting. This safeguard does not replace approval
or backup. After any approved remediation, separately run
`supabase/operations/validate_rag_owner.sql` and verify `convalidated`.

**Previously deleted production records are not recoverable from a code fix.**
Restore to an isolated database from an approved backup/PITR point, compare and
recover only the reviewed records with their authoritative owners. Never restore
an old production snapshot over live data as an ad-hoc rollback.

## 4. OAuth, origin and encryption operations

- Register the exact HTTPS callback, normally
  `https://<app-domain>/api/tools?action=plugin.connection.callback&provider=<provider>`.
  Canonical origin: `KAVORA_PLUGIN_OAUTH_BASE_URL`, then `NEXT_PUBLIC_SITE_URL`;
  provider-specific redirect overrides take precedence. Invalid configured
  origins fail closed instead of silently falling back to request headers.
- Verify the chosen provider's documented scopes, PKCE behavior, issuer and
  callback restrictions in [CONNECTIONS](plugins/CONNECTIONS.md). Supabase's UI
  connection mode is a scoped PAT, not the OAuth button. Do not reuse a broad
  personal token when a limited project/organization scope suffices.
- Keep the browser-binding cookie HttpOnly/Secure/SameSite=Lax and callbacks
  no-store/no-referrer. Never include OAuth codes, state, cookies, PATs, encrypted
  envelopes or raw callback URLs in logs/support tickets. Duplicate callback
  parameters and simultaneous code/error are rejected before consuming state.
- The trusted ingress must **overwrite** untrusted `X-Forwarded-Host` /
  `X-Forwarded-Proto`; app-side syntax validation does not authenticate a proxy.
  `KAVORA_TRUSTED_ORIGINS` is an exact-origin allowlist, not a wildcard. Keep
  origin-less production POSTs denied unless explicitly provisioning a trusted
  API client (`KAVORA_ALLOW_NO_ORIGIN=true`).
- To rotate `KAVORA_PLUGIN_ENCRYPTION_KEY`: generate an independent 32-byte key;
  retain the old primary in `KAVORA_PLUGIN_ENCRYPTION_KEY_PREVIOUS`, then deploy
  the new primary across all instances. New connections/refreshes encrypt with
  the new key; old rows decrypt with retained keys. **Reading a token does not
  bulk re-encrypt it.** Refresh/reconnect through the service, including PAT and
  non-expiring rows that will not rotate themselves. Wait out the 10-minute
  OAuth-state TTL plus in-flight/deployment overlap; inspect key IDs/counts only.
  Retire a key only after all connection ciphertext and pending verifiers no
  longer need it. Backups also need their matching decrypt keys, held separately.
- If a key is lost, do not overwrite ciphertext or guess replacements: restore
  approved key material or have affected owners reconnect. If compromised,
  revoke provider grants, rotate app credentials/encryption keys, invalidate
  affected sessions and assess exposure. Rotating encryption alone does not
  revoke stolen provider tokens.
- Owner-cookie secret rotation is independent: retain old signing secrets via
  `KAVORA_OWNER_SECRET_PREVIOUS` until migrated/expired. Dropping them early
  strands guest owners' storage. A service-role-key leak requires provider-side
  key rotation plus investigation; no application-level RLS policy can contain it.

## 5. Health, audit and incident response

`GET /api/health` is no-store and returns safe configuration booleans/codes (503
for critical production readiness failures). **200 does not prove network
reachability, correct grants, migrations, encryption setup or live providers.**
Check plugin connection readiness separately through authenticated `/api/tools`
actions. Do not expose temporary debug configuration beyond its intended window.

Monitor request/error rates and latency, `AUTH_UNAVAILABLE`,
`PERSISTENCE_UNAVAILABLE`, `INVALID_REDIRECT_URI`, `CONCURRENT_MODIFICATION`,
rate-limit backend outages, step timeouts and MCP protocol failures. Correlate
with credential-free trace IDs and codes, never prompt/token/error-body dumps.

Tool execution audit delivery is **best-effort**, not a durable compliance queue:
2 s producer timeout, 8 in-flight inserts per sink by default, no unbounded queue,
and excess events dropped with a capacity diagnostic. A fetch that ignores abort
continues occupying its admission slot until it settles, preventing zombie work
from growing without bound. Database/HTTP failures cannot fail the tool action;
audit gaps therefore need operational monitoring. OAuth state/token/status
mutations and their audit events remain atomic SQL transactions.

MCP outbound requests use a validated DNS snapshot pinned into the actual socket
lookup, preserve TLS hostname/SNI checks, reject any non-global answer and every
redirect, and enforce decoded response bytes / request deadlines (defaults 5 MiB,
20 s, 16 KiB headers). Do not disable verification, add private hosts or raise
limits indiscriminately to fix a failing integration. Investigate provider DNS,
size and response behavior first. Runtime gates/timeouts are per application
process, not a fleet-wide concurrency controller or sandbox for arbitrary
non-cooperative third-party code.

`pg_cron` is optional: the extension-absent path is tested. On a platform with the
extension, an authorized operator must check its installed schema, the
`kavora-purge-expired-plugin-oauth-states` job and recent run details, or provision
an approved scheduler for the service-only purge RPC. Do not infer a running job
from a successful migration. The default CI does not install/test `pg_cron`.

For a suspected data/grant incident, stop affected traffic first, preserve
sanitized diagnostics and backup references, and inspect live RLS/ACLs/functions
with read-only catalog queries/advisors. Never broaden browser grants or turn
off forced RLS to restore availability. The optional security verifier requires
explicit `--live` and only checks narrow read-only HTTP behavior; SQL catalog
review and the staging end-to-end smoke are separate gates.

## 6. Rollback and restore rehearsal

1. Prefer application rollback to the last tested artifact; keep compatible
   additive schema and retained decrypt keys. Do not automatically undo indexes,
   drop tables/RPCs, reintroduce orphan deletion or weaken new constraints.
2. Confirm schema compatibility before rollback and drain in-flight work. Preserve
   callback/key overlap; restarting does not restore consumed OAuth state or
   unrotate a provider's single-use refresh token. Owners may need to reconnect.
3. Restore backups into an **isolated** target. Reapply current least-privilege
   grants/RLS and review migration history, extension state, FK validity, row
   counts, owner isolation and ciphertext decryptability. Match the encryption
   keyring to the backup without exposing it. Restrict/remove restored OAuth
   states and avoid contacting providers with stale refresh tokens until reviewed.
4. Exercise authenticated sign-in, settings isolation, a synthetic OAuth/PAT
   connection, one safe read tool, audit delivery and scheduler status in staging.
   A real provider smoke uses a dedicated test account with minimal permissions.
5. Record measured recovery time and recovered data interval (RTO/RPO), not targets
   invented in documentation. Only an approved cutover can promote the restored
   target. No hosted restore or backup recovery is performed by repository tests.

Reference behavior was checked against the [Supabase changelog](https://supabase.com/changelog.md),
[CLI v3 migration notes](https://supabase.com/changelog/supabase-cli-v3),
[RLS docs](https://supabase.com/docs/guides/database/postgres/row-level-security),
and [cron quickstart](https://supabase.com/docs/guides/cron/quickstart). Recheck
current documentation and `--help` before running version-sensitive procedures.
