# Kavora

**Next-gen AI Agent Workspace** — a focused workspace for streaming AI conversations, grounded research, and secure tool integrations.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

[**Live Demo**](https://kavora-lyart.vercel.app) · [Architecture](docs/ARCHITECTURE.md) · [Plugin orchestration](docs/plugins/ORCHESTRATION.md) · [Security](docs/plugins/CONNECTIONS.md) · [Testing](docs/TESTING.md) · [Operations](docs/PRODUCTION_RUNBOOK.md)

Kavora brings model routing, research, and connected services into one workspace. Its server-side orchestration layer keeps credentials private, validates every tool call, and makes policy—not the model—the authority on what can run.

## Features

- **Connected tools, with control built in.** Use GitHub read tools, Supabase integrations, and grounded Web Search. The plugin system also supports Vercel, Linear, and Figma connections. Search uses Tavily and returns source-backed answers rather than silently falling back to ungrounded chat.
- **Human-in-the-loop policy.** Before a proposed tool step can execute, the Policy Layer verifies its owner, connection, declared schema, granted scopes, and risk. Read-only tools can run automatically; write or destructive steps are suspended as `awaiting-approval` until an authenticated user grants approval for that specific step. Model output and tool output can never approve an action. The automatic chat tool-call path is read-only.
- **A live, streaming workspace.** Chat streams through server-sent events (SSE), including answer deltas, tool activity, search status, citations, and usage metadata. Stop and retry controls keep the interface responsive while work is in progress.
- **Adaptive model routing.** Choose a Kavora response tier while the server routes to configured providers and can fail over when a lane is slow or unavailable.
- **Research and multimodal workflows.** Run multi-step Deep Research, work with supported file attachments, and dictate messages by voice. See the [voice guide](docs/VOICE-DICTATION.md) and [attachment guide](docs/MULTIMODAL-ATTACHMENTS.md).

## Technology

| Area                 | Stack                                                                                                                                                     |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web application      | Next.js App Router, React, TypeScript, Tailwind CSS                                                                                                       |
| AI providers         | OrcaRouter (`https://api.orcarouter.ai/v1`, GLM 5.3 and the other flagship models) as the default provider when `TOKENROUTER_API_KEY` is configured; NVIDIA NIM, Groq, Gemini and OpenRouter lanes are optional failover |
| Search               | Tavily Web Search                                                                                                                                         |
| Auth and persistence | Supabase Auth and PostgREST, with PostgreSQL Row Level Security                                                                                           |
| Hosting              | Vercel                                                                                                                                                    |

## Architecture and security

The browser talks to same-origin Next.js routes. `/api/chat` streams responses and progress to the workspace; `/api/tools` handles plugin actions; research runs through a dedicated server route. Server-side adapters connect to model, search, and plugin providers, while persistence is mediated through Supabase's HTTP APIs.

Plugin connections require a verified Supabase Auth account. OAuth uses PKCE and browser-bound, single-use state. Access tokens, refresh tokens, and PKCE verifiers are encrypted at rest with **AES-256-GCM**, using server-only key material and authenticated context bound to the owner, provider, and token purpose. Supabase policies and grants keep credential tables inaccessible to browser roles. The orchestration runtime also sanitizes tool results, applies timeouts and limits, and writes credential-free audit events.

> **Keep secrets server-side.** Never expose `SUPABASE_SERVICE_ROLE_KEY`, `KAVORA_OWNER_SECRET`, `KAVORA_PLUGIN_ENCRYPTION_KEY`, deployment-managed provider API keys, OAuth client secrets, or Redis tokens through a `NEXT_PUBLIC_*` variable. Only intentionally public values—such as the Supabase project URL and publishable/anon key—belong in browser configuration.

For the detailed design, see [Architecture](docs/ARCHITECTURE.md), [Plugin orchestration](docs/plugins/ORCHESTRATION.md), and [Secure plugin connections](docs/plugins/CONNECTIONS.md).

## Production Environment & Deployment Security

> **CRITICAL SECURITY WARNING**
> Never expose `SUPABASE_SERVICE_ROLE_KEY`, `KAVORA_OWNER_SECRET`, `UPSTASH_REDIS_REST_TOKEN`, `TAVILY_SEARCH_API_KEY`, or any LLM `*_API_KEY` in `NEXT_PUBLIC_*` environment variables. Next.js inlines every `NEXT_PUBLIC_*` variable into client JavaScript bundles, which would leak full administrative database access (`service_role` has `BYPASSRLS`, including forced RLS) or allow anyone to forge signed `kavora_owner` cookies for arbitrary workspace owners.

### Required production environment variables

| Variable                                | Scope       | Failure mode if missing / unset                                                                                                                                                                 |
| --------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `KAVORA_OWNER_SECRET`                   | Server-only | `getOwner()` throws in production; owner-scoped endpoints (`/api/threads`, `/api/rag/*`, `/api/live-token`) fail closed with `503` instead of falling back to a shared owner. |
| `NEXT_PUBLIC_SUPABASE_URL`              | Browser URL | Durable persistence is treated as unconfigured: `/api/threads` fails closed with `503 PERSISTENCE_UNAVAILABLE` in production.                                                                    |
| `SUPABASE_SERVICE_ROLE_KEY`             | Server-only | PostgREST calls lack `service_role` credentials, so `/api/threads` and `/api/rag/*` fail closed (`503 PERSISTENCE_UNAVAILABLE`).                                                                  |
| `UPSTASH_REDIS_REST_URL`                | Server-only | Logs a one-time production warning and falls back to per-instance in-memory sliding-window rate limiting (limits are not shared across serverless instances).                                   |
| `UPSTASH_REDIS_REST_TOKEN`              | Server-only | Same as above: disables distributed atomic Lua rate limiting and falls back to per-process memory rate limiting.                                                                                |
| `KAVORA_MEMORY_SERVER_SYNC`             | Server-only | Default `false`: server-side RAG memory sync is disabled and `/api/rag/*` routes are blocked (`403`) by the server kill switch; the local browser Memory Vault still works.                     |
| `NEXT_PUBLIC_KAVORA_MEMORY_SERVER_SYNC` | Browser     | Default `false`: client-side Memory Vault server sync stays disabled and memories remain in local browser storage.                                                                              |
| `KAVORA_SERVER_PROVIDERS`               | Server-only | Default `on`. Set to `'off'` to block all server-side LLM provider keys and disable `/api/live-token` (`503 LIVE_DISABLED`).                                                                    |
| `TAVILY_SEARCH_API_KEY`                 | Server-only | The Web Search toggle reports `not configured` and refuses grounded search turns without affecting standard chat.                                                                               |

Keep all secrets server-side: only intentionally public values (the Supabase project URL and publishable/anon key) belong in `NEXT_PUBLIC_*` configuration. `.env.example` documents every variable with placeholder values; generate strong random values (`openssl rand -hex 32`) rather than reusing examples.

### Database migrations & Supabase deployment

Use **all** tracked SQL migrations in `supabase/migrations/` in timestamp/filename order, not a partial list. Fresh installations now bootstrap RAG; existing installations need the additive `20261211003000_audit_runtime_safety.sql` before the updated OAuth service. Tool-audit SQL has a unique version `20261211003216` after fixing a historical duplicate timestamp.

**Before any hosted rollout**, follow the [production runbook](docs/PRODUCTION_RUNBOOK.md): inspect actual migration history/schema, verify backups and a staging restore, run read-only orphan preflight, preview the selected target, then obtain approval. Do not blindly repair history, delete orphan settings or automatically validate legacy constraints. Settings and unowned RAG rows are retained; new invalid writes remain blocked by `NOT VALID` constraints.

The historical `20261128000200_rag_purge_legacy.sql` version is now a no-op. Manual destructive maintenance lives outside automatic migrations under `supabase/operations/`; it never belongs in ordinary deployment. No repository test or CI job changes production data.

### Live Supabase RLS & Grants Verification SQL

After applying migrations, run the following read-only verification queries in the **Supabase SQL Editor** to confirm that Row Level Security is enabled and forced (`relrowsecurity = true` and `relforcerowsecurity = true`), that `anon` and `authenticated` hold **zero** table privileges on `public.kavora_rag_documents`, and that the `service_role` policy is installed:

```sql
-- 1. Verify RLS is both ENABLED and FORCED on public.kavora_rag_documents
SELECT
  n.nspname AS schema_name,
  c.relname AS table_name,
  c.relrowsecurity AS rls_enabled,
  c.relforcerowsecurity AS rls_forced
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname = 'kavora_rag_documents';
-- Expected: rls_enabled = true, rls_forced = true

-- 2. Verify anon and authenticated have ZERO privileges on kavora_rag_documents
SELECT
  grantee,
  privilege_type
FROM information_schema.role_table_grants
WHERE table_schema = 'public'
  AND table_name = 'kavora_rag_documents'
  AND grantee IN ('PUBLIC', 'anon', 'authenticated');
-- Expected: 0 rows returned

-- 3. Verify active RLS policies
SELECT
  pol.polname AS policy_name,
  pol.polcmd AS command,
  ARRAY(
    SELECT rolname FROM pg_roles WHERE oid = ANY(pol.polroles)
  ) AS allowed_roles
FROM pg_policy pol
JOIN pg_class c ON c.oid = pol.polrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname = 'kavora_rag_documents';
-- Expected: kavora_rag_documents_service_role_only -> {service_role}
```

### Legacy Unowned RAG Rows (`owner_id IS NULL`) Runbook

Rows written to `public.kavora_rag_documents` prior to per-owner RAG isolation have `owner_id IS NULL`. Application queries strictly scope reads and mutations by authenticated cookie `owner_id`, so `NULL`-owner rows are never returned or auto-claimed, and `20261129000100_rag_rls_and_grants.sql` blocks any new `NULL` or blank `owner_id` writes via `kavora_rag_documents_owner_id_required_chk` (`NOT VALID`).

Retain these rows unless an approved retention decision requires cleanup. Inspect and back up before any remediation; never invent ownership. The [production runbook](docs/PRODUCTION_RUNBOOK.md#3-orphan-retention-and-deferred-constraints) describes restore and settings-orphan procedures. For legacy RAG:

1. **Inspect legacy unowned rows** in the Supabase SQL Editor (or `psql`) to see whether any historical rows exist and back up anything you need to retain:
   ```sql
   SELECT count(*) AS legacy_unowned_rows
   FROM public.kavora_rag_documents
   WHERE owner_id IS NULL OR length(btrim(owner_id)) = 0;
   ```
2. **When to run the manual purge**: only execute the purge **after** the updated Kavora server enforcing `KAVORA_OWNER_SECRET` and per-owner RAG isolation is deployed across all production instances and any desired legacy documents have been exported or re-indexed by their owners. The operator-only `supabase/operations/purge_legacy_rag.sql` requires explicit session confirmation and bounded timeouts. After approval, in a secure operator session:
   ```bash
   psql "$OPERATOR_DATABASE_URL" -v ON_ERROR_STOP=1 \
     -c "SET kavora.confirm_legacy_rag_purge = 'on'" \
     -f supabase/operations/purge_legacy_rag.sql
   ```
3. **Validate the `CHECK` constraint**: once the preflight above returns `0` (including blank owners), promote `kavora_rag_documents_owner_id_required_chk` from `NOT VALID` to fully validated (`convalidated = true` without requiring a table rewrite):
   ```sql
   BEGIN;
   SET LOCAL lock_timeout = '2s';
   SET LOCAL statement_timeout = '60s';
   ALTER TABLE public.kavora_rag_documents
     VALIDATE CONSTRAINT kavora_rag_documents_owner_id_required_chk;
   COMMIT;

   -- Confirm convalidated = true:
   SELECT conname, convalidated
   FROM pg_constraint
   WHERE conname = 'kavora_rag_documents_owner_id_required_chk';
   ```

## Local development

### Requirements

- Node.js **24.x** (see `.nvmrc`)
- npm
- A Supabase project and provider credentials only for the services you want to enable

### 1. Clone and install

```bash
git clone https://github.com/areebausaf742-design/kavora-.git
cd kavora-
npm ci
```

### 2. Configure environment variables

Create a local environment file from the template:

```bash
cp .env.example .env.local
```

Add the credentials for the features you plan to use:

| Feature                                        | Variables to configure                                                                                                                                                                         |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model responses                                | `TOKENROUTER_API_KEY` for OrcaRouter (`https://api.orcarouter.ai/v1`), or the provider keys you use (for example `NVIDIA_API_KEY`, `GROQ_API_KEY` or `GEMINI_API_KEY`). Set `KAVORA_PRIMARY_PROVIDER` only if you want to override provider selection. |
| Grounded Web Search                            | `TAVILY_SEARCH_API_KEY`                                                                                                                                                                        |
| Verified accounts and durable Supabase storage | `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, and server-only `SUPABASE_SERVICE_ROLE_KEY`                                                                                       |
| Plugin OAuth connections                       | `KAVORA_PLUGIN_ENCRYPTION_KEY`, `KAVORA_PLUGIN_OAUTH_BASE_URL`, and the OAuth client ID/secret for each provider you enable                                                                    |
| Production owner cookies                       | `KAVORA_OWNER_SECRET` (required in production; set a strong random value for local testing too)                                                                                                |

Generate strong secrets rather than reusing example values. For example, `openssl rand -hex 32` produces 32 random bytes in hex; use a separate value for `KAVORA_OWNER_SECRET` and `KAVORA_PLUGIN_ENCRYPTION_KEY`. OAuth credentials and all service-role/provider keys must stay server-only. Full variable descriptions and provider callback setup are in [`.env.example`](.env.example) and the [plugin connection guide](docs/plugins/CONNECTIONS.md).

Some optional services can remain unconfigured during local development. Web Search requires Tavily; verified accounts and durable persistence require Supabase; plugin connections additionally require encryption and provider OAuth configuration. Apply the relevant tracked Supabase migrations before using the corresponding production-backed feature.

### 3. Start the app

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

## Development checks

```bash
npm run typecheck  # TypeScript checks
npm run lint       # ESLint
npm run test       # Unit/mocked contracts + real TLS MCP (not PostgreSQL)
npm run build      # Production build
npm run check      # Typecheck, lint, default tests, and build
npm run test:db    # Actual PostgreSQL; dedicated TEST_DATABASE_URL required
npm run test:mcp   # Focused real TLS/SDK + MCP unit tests
npm run test:oauth # Focused OAuth/service/route contracts
npm run validate:env # Offline production config diagnostics (no network)
npm run test:answer-quality # Offline answer-quality dataset, evaluator, and routing tests
npm run answer-quality -- --list-models # Offline live-benchmark model inventory
# See docs/ANSWER-QUALITY.md for the explicit --live benchmark workflow.
npm run test:e2e   # Chromium + an already-running built app required
```

See [Testing](docs/TESTING.md) for disposable PostgreSQL setup, exact layer boundaries and CI commands. Passing mocked routes or SQL-text checks is not evidence of hosted Supabase/Auth/PostgREST/provider behavior.

### Caller-owned keys (BYOK compatibility)

The API accepts a caller's own `providerConfig.apiKey` (or supported BYOK headers) for one request. That credential is inherently known to its submitting client; the product UI has no key-entry screen. It is not a deployment-held secret, is not echoed/stored by the chat engine, and must be sent over HTTPS to Kavora, never in a URL. BYOK stays on its selected provider lane instead of spending deployment keys on failure. See the [credential boundary](docs/ARCHITECTURE.md#credential-boundaries-and-byok); the server-only rule above applies to deployment-managed credentials without exception.

## Project docs

- [System architecture](docs/ARCHITECTURE.md)
- [Test architecture and focused commands](docs/TESTING.md)
- [Production rollout, recovery and operations](docs/PRODUCTION_RUNBOOK.md)
- [Plugin contracts](docs/plugins/CONTRACTS.md)
- [Plugin orchestration and policy](docs/plugins/ORCHESTRATION.md)
- [OAuth connections and key rotation](docs/plugins/CONNECTIONS.md)
- [Chat and plugin tool calling](docs/plugins/CHAT-TOOL-CALLING.md)
- [Voice dictation](docs/VOICE-DICTATION.md)
- [Multimodal attachments](docs/MULTIMODAL-ATTACHMENTS.md)
- [Deep Research and Autopilot notes](docs/AUTOPILOT.md)

## Packages

- [`packages/human-approval-policy`](packages/human-approval-policy) — the human-approval policy layer for AI tool calls, extracted as a standalone, zero-dependency library (`@kavora/human-approval-policy`). Ownership, scope, fail-safe risk classification, and per-step user approvals where model output can never approve its own action.

## License

Released under the [MIT License](LICENSE). By contributing, you agree that your contributions are licensed under the same license.
