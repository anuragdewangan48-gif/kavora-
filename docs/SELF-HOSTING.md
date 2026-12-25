# Self-hosting quickstart

This guide takes you from `git clone` to Kavora running on your machine, then to a deployment on Vercel or any Node host. For operations and system design, see the [Production Runbook](PRODUCTION_RUNBOOK.md) and [Architecture](ARCHITECTURE.md).

## Requirements

- Node.js 24.x (see `.nvmrc`) and npm
- Git
- One model provider API key, such as a Gemini key

Supabase and Tavily are not needed for your first chat.

## 1. Run it locally

```bash
git clone https://github.com/areebausaf742-design/kavora-.git
cd kavora-
npm ci
cp .env.example .env.local
```

On Windows PowerShell, replace the last command with:

```powershell
Copy-Item .env.example .env.local
```

Open `.env.local` and add one provider key:

```bash
GEMINI_API_KEY=your-key
```

The template contains placeholder values that look like real settings. For a first run, clear these lines so the app doesn't try to connect to services that don't exist:

```bash
SUPABASE_URL=
NEXT_PUBLIC_SUPABASE_URL=
SUPABASE_SERVICE_ROLE_KEY=
NEXT_PUBLIC_SUPABASE_ANON_KEY=
UPSTASH_REDIS_REST_URL=
UPSTASH_REDIS_REST_TOKEN=
```

Then start the app:

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) and send a message.

### What each feature needs

| Feature | What to set |
| --- | --- |
| Plain chat | One provider key |
| Web Search | `TAVILY_SEARCH_API_KEY` |
| Sign-in and saved data in Supabase | `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` |
| Plugin connections | Supabase sign-in, `KAVORA_PLUGIN_ENCRYPTION_KEY`, `KAVORA_PLUGIN_OAUTH_BASE_URL`, and the provider's OAuth client ID and secret |

Supabase features also need the migrations in `supabase/migrations/` (see step 3).

> **Keep secrets on the server.** Never put a service role key, owner secret, encryption key, Redis token or provider API key in a `NEXT_PUBLIC_*` variable. Those values are visible in the browser.

## 2. Check your configuration

```bash
npm run validate:env
```

This runs offline and never prints secret values. It always checks against **production** requirements, so `"ready": false` is expected for a local setup without Supabase.

- `issues` lists settings you must fix before deploying.
- `warnings` lists optional features that are off or running in a fallback mode.
- `"ready": true` means the settings have a valid shape. It does not test that your keys work, and the untouched template placeholders can pass.

To run type checks, lint, tests and a production build:

```bash
npm run check
```

## 3. Deploy to Vercel or another Node host

1. Apply **all** SQL files in `supabase/migrations/` in filename order. If you're upgrading an existing install, read the [Production Runbook](PRODUCTION_RUNBOOK.md) and back up first.
2. Add your environment variables in your host's secrets settings.

| Variable | Needed in production? | Purpose |
| --- | --- | --- |
| `KAVORA_OWNER_SECRET` | Required | Signs the guest owner cookie |
| `NEXT_PUBLIC_SUPABASE_URL` | Required | Supabase project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Required | Server-side database access |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Required for sign-in | Public key used by the browser |
| Provider key, such as `GEMINI_API_KEY` | Recommended | Model responses |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | Recommended | Rate limits shared across instances |
| `TAVILY_SEARCH_API_KEY` | Only for Web Search | Web Search |
| `KAVORA_MEMORY_SERVER_SYNC`, `NEXT_PUBLIC_KAVORA_MEMORY_SERVER_SYNC` | Optional, off by default | Server-side memory sync |
| `CRON_SECRET` | Needed for attachment cleanup | Protects the cleanup job |

Generate each secret separately with `openssl rand -hex 32`. Don't deploy any placeholder values.

3. Run the three read-only queries under [Live Supabase RLS & Grants Verification SQL](../README.md#live-supabase-rls--grants-verification-sql) in the Supabase SQL Editor. Check that:
   - RLS is enabled and forced on `public.kavora_rag_documents`.
   - `PUBLIC`, `anon` and `authenticated` have no privileges on that table.
   - The `kavora_rag_documents_service_role_only` policy allows `service_role`.
4. Deploy through Vercel, or on another Node host run:

```bash
npm run build
npm run start
```

## 4. Verify your deployment

The last two checks need a plugin connection. See [Plugin Connections](plugins/CONNECTIONS.md).

- [ ] Sign in at `/sign-in`.
- [ ] Send a chat message and confirm the reply streams in.
- [ ] Run one read-only tool call.
- [ ] Ask for an action that writes data and confirm it pauses at `awaiting-approval`.
