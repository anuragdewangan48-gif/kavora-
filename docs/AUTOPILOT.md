# Kavora Autopilot

## Stage 1 & Stage 2: durable worker queue and KCIE execution

The Autopilot worker infrastructure uses a private Postgres job queue, schedules, worker
heartbeats, lease-based claims, idempotency keys, capped retries, and retained job results.
Concurrent workers claim rows with `FOR UPDATE SKIP LOCKED`; a crashed worker's job becomes
eligible again after its lease expires. Job handlers remain idempotent because a worker can
finish an external side effect and crash before acknowledging the job.

Allowlisted job types:

- `worker_heartbeat` (every 15 minutes): validates worker liveness and queue lease lifecycle.
- `kcie_scan` (every 60 seconds): when `KAVORA_KCIE_ENABLED=on`, calls
  `kavora_kcie_enqueue_pending_evaluations` (batch cap `50`) to queue completed answers for
  owners who explicitly enabled **"Help improve Kavora"** consent, and expires stale
  proposed candidates (`> 90` days). Skips cleanly when `KAVORA_KCIE_ENABLED=off`.
- `kcie_evaluate`: when `KAVORA_KCIE_ENABLED=on`, calls `POST /api/internal/kcie/evaluate`
  over HTTPS with `Authorization: Bearer $KAVORA_KCIE_WORKER_SECRET` and concurrency `1`.
  Payloads carry **only** `{"evaluation_id": "<uuid>"}` — never raw user conversations.
  Deleted messages and opted-out owners complete cleanly without retry; `429` and `5xx`
  responses fail into the bounded exponential retry schedule. See [KCIE](KCIE.md).

The worker does not execute arbitrary payloads, mutate code, send emails, or open GitHub
PRs.

The worker is a separate Node.js 24 process (`Dockerfile.autopilot`), not a Next.js route,
browser timer, or Vercel function. It uses the existing Supabase URL and server-only
service role key. The worker is disabled unless `AUTOPILOT_WORKER_ENABLED=on`; it validates
HTTPS URLs, bounds poll/lease settings, uses request timeouts, emits structured logs
without provider response bodies or user content, and exits cleanly on `SIGINT`/`SIGTERM`.

## Running and container deployment

Run locally or on a dedicated host with `npm run autopilot:worker` (or build
`Dockerfile.autopilot`, which pins Node.js 24 LTS, installs production-only dependencies,
drops privileges to `USER node`, and forwards `SIGTERM` directly to
`node scripts/autopilot-worker.mjs`) after applying the tracked Supabase migrations and
configuring server-only environment variables:

- `AUTOPILOT_WORKER_ENABLED=on`
- `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`
- When enabling KCIE: `KAVORA_KCIE_ENABLED=on`, `KAVORA_APP_BASE_URL`, and
  `KAVORA_KCIE_WORKER_SECRET` (never `NEXT_PUBLIC_*`)

Never bake `.env` files or secrets into the Docker image. Each process receives a unique
worker ID, even when replicas share the same configured `AUTOPILOT_WORKER_ID` prefix.

This repository change does not apply migrations to production, create a remote container
app, configure cloud secrets, or start a live worker. Until an operator applies
`20261214130000_kcie_continuous_intelligence.sql` through the reviewed pipeline and deploys
the worker with approved search/model budgets, all flags remain `off` by default.

## Infrastructure direction

- Reuse Supabase Postgres for operational records, KCIE metadata, and queue state; no
  external queue service or database dependency is added.
- Run a dedicated remote Node.js 24 worker (`Dockerfile.autopilot`) for polling and
  scheduling. Vercel functions remain request-bound and host `/api/internal/kcie/evaluate`
  only when invoked by an authenticated worker holding an active database lease.
- Enforce explicit hourly evaluation caps (`KAVORA_KCIE_MAX_EVALUATIONS_PER_HOUR`, default
  `60`) and per-answer search caps (`KAVORA_KCIE_MAX_SEARCHES_PER_ANSWER`, default `2`).
