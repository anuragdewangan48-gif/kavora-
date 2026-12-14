# KCIE — Kavora Continuous Intelligence Engine

KCIE is Kavora's asynchronous post-delivery answer evaluation and continuous-improvement
system. It audits completed assistant responses in the background for owners who have
explicitly opted in, without adding latency, database writes, or extra LLM passes to normal
chat streaming.

---

## 1. Architecture & Zero-Latency Guarantee

Normal chat responses (`POST /api/chat` and `src/lib/ai/engine.ts`) are **completely
untouched** by KCIE:

- No evaluation call, awaited database write, `after()`, `waitUntil()`, or background
  promise runs inside `/api/chat` or the streaming engine.
- Ordinary direct chat never queries KCIE tables at runtime.
- KCIE operates exclusively out-of-band through the existing Postgres Autopilot worker
  queue (`kavora_autopilot_jobs` / `kavora_autopilot_schedules`) and a dedicated internal
  worker endpoint (`POST /api/internal/kcie/evaluate`).

### End-to-end flow

1. **Opt-in consent (`kavora_kcie_preferences`)**: Users control a single **"Help improve
   Kavora"** toggle in Settings → Privacy (`GET` / `PATCH /api/privacy/ai-learning`),
   keyed by Kavora's signed `kavora_owner` identity and **disabled (`false`) by default**.
2. **Scheduled scan (`kcie_scan`)**: Every 60 seconds (when the remote worker and
   `KAVORA_KCIE_ENABLED=on` are enabled), `kavora_kcie_enqueue_pending_evaluations` scans up
   to 50 recent completed assistant messages belonging **only** to opted-in owners, pairs
   each with its nearest preceding user message in the same thread, inserts a `queued`
   row in `kavora_kcie_evaluations`, and atomically enqueues an idempotent `kcie_evaluate`
   job whose payload contains **only** `{"evaluation_id": "<uuid>"}`.
3. **Worker dispatch (`kcie_evaluate`)**: `scripts/autopilot-worker.mjs` claims one job at a
   time (`FOR UPDATE SKIP LOCKED`, concurrency `1`), renews its lease while running, and
   calls `POST /api/internal/kcie/evaluate` with `Authorization: Bearer $KAVORA_KCIE_WORKER_SECRET`.
4. **Lease & consent verification**: `kavora_kcie_get_evaluation_input` verifies in SQL that
   the job is `running`, leased to `workerId`, unexpired, and bound to `evaluationId`, and
   re-checks live owner consent and hourly rate limits before returning message content.
5. **Bounded evaluation (`src/lib/ai/kcie/evaluator.ts`)**:
   - Classifies the turn via `understandTurn` and `decideReliability`.
   - Skips greetings, creative writing, subjective opinions, and non-factual turns
     (`verdict = 'not_applicable'`, zero external searches).
   - Extracts up to **12** material claims via `extractMaterialClaims`, strips PII/secrets,
     and executes at most **2** sanitized Tavily searches (up to **3** hits/search, `8s`
     timeout, max **8** ranked sources retained via `rankSearchEvidence`).
   - Audits grounding with `buildEvidenceSet`, `auditDraft`, `snapshotFromWebSearch`, and
     `verifyAnswer`.
   - Distinguishes `supported`, `weakly_supported`, `potentially_unsupported`,
     `contradicted` (requires direct polarity or numeric conflict on overlapping subject
     tokens — an unsupported claim is **not** marked false), `insufficient_evidence`, and
     `not_applicable`.
   - Optionally runs a secondary server-owned LLM judge when
     `KAVORA_KCIE_JUDGE_ENABLED=on` (`10s` timeout, `512` max tokens, strict JSON schema,
     never BYOK, never overruling deterministic contradictory evidence).
6. **Minimal persistence & candidate staging**: `kavora_kcie_save_evaluation_result` stores
   verdict, risk classification, grounding score, bounded issue codes, SHA-256 content
   hashes, and public evidence URLs/domains/titles. Raw user questions and answers are
   **never** duplicated into `kavora_kcie_evaluations` or `kavora_kcie_candidates`.

---

## 2. Privacy, Consent, Retention & Deletion

- **Default off**: No owner is evaluated unless `kavora_kcie_preferences.enabled = true`.
- **Immediate opt-out enforcement**: Toggling **"Help improve Kavora"** off immediately:
  - prevents `kcie_scan` from queueing new evaluations for that owner,
  - transitions any `queued` or `running` evaluations for that owner to `skipped`
    (`owner_opted_out`),
  - blocks `kavora_kcie_get_evaluation_input` and `kavora_kcie_save_evaluation_result` from
    reading or recording results or candidates.
- **PII & secret redaction**: Emails, phone numbers, payment card sequences, SSNs, IPv4
  addresses, bearer tokens, and API keys are redacted before any external Tavily query or
  candidate summary is constructed. Full private conversations are never sent to search
  providers.
- **Deletion guarantees**:
  - `kavora_replace_thread_records` prunes orphaned `kavora_kcie_evaluations` rows whenever
    a thread or message is deleted from an owner's workspace, while preserving completed
    evaluations for messages that remain in the workspace.
  - `kavora_delete_owner_data(p_owner_id, p_scope, p_settings_user_id)` explicitly deletes
    all `kavora_kcie_evaluations` and owner-scoped `kavora_kcie_candidates` for `'chats'`
    and `'all'`, and deletes `kavora_kcie_preferences` on `'all'`.
  - Queued jobs referencing deleted messages or deleted evaluations finish cleanly as
    `skipped_deleted` without failing or retrying.
- **Candidate retention & human review**: Proposed candidates expire automatically after
  **90 days** (`review_status = 'expired'`) during scheduled scans. Candidates are **never**
  auto-approved and never automatically mutate prompts, model routing, retrieval weights,
  or live chat answers.

---

## 3. Environment Flags & Budgets

All KCIE switches default to **disabled**:

| Variable | Default | Purpose |
| --- | --- | --- |
| `AUTOPILOT_WORKER_ENABLED` | `off` | Master switch for `scripts/autopilot-worker.mjs`. |
| `KAVORA_KCIE_ENABLED` | `off` | Enables `/api/internal/kcie/evaluate` and worker `kcie_scan` / `kcie_evaluate` execution. |
| `KAVORA_KCIE_WORKER_SECRET` | *(empty)* | Server-only shared secret (`>= 24` chars; recommended `openssl rand -hex 32`) verified in constant time. Never `NEXT_PUBLIC_`. |
| `KAVORA_APP_BASE_URL` | *(empty)* | Canonical HTTPS origin of the Kavora app called by the remote worker. |
| `KAVORA_KCIE_JUDGE_ENABLED` | `off` | Optional server-key secondary LLM judge (`off` uses deterministic KIR + reliability verification only). |
| `KAVORA_KCIE_MAX_EVALUATIONS_PER_HOUR` | `60` | Global hourly completed-evaluation ceiling (`1..1000`). Excess jobs receive `429` and retry with backoff. |
| `KAVORA_KCIE_MAX_SEARCHES_PER_ANSWER` | `2` | Maximum sanitized Tavily searches per evaluated factual answer (`0..2`). |

---

## 4. Candidate Review Lifecycle

`public.kavora_kcie_candidates` separates proposals into four categories:

- `knowledge`: Factual contradictions or numeric discrepancies backed by authoritative
  public evidence references.
- `prompt`: Formatting, freshness qualification, citation hygiene, or overconfidence issues.
- `routing`: High-stakes or current-events turns that lacked live retrieval or showed
  cross-signal ambiguity.
- `retrieval`: Stale or insufficient external search coverage on factual claims.

A candidate is recorded only when backed by **strong independent evidence** or **repeated
occurrences** (`>= 2` evaluations for the owner/issue), deduplicated by SHA-256
fingerprint, and initialized with `review_status = 'proposed'`. Human operators inspect
proposed rows via service-role SQL tooling and transition `review_status` to `approved` or
`rejected` (`reviewed_at = now()`) as part of offline prompt/retrieval engineering — never
via automatic runtime self-modification.

---

## 5. Emergency Disablement

To halt KCIE immediately without affecting chat or redeploying the database:

1. Set `KAVORA_KCIE_ENABLED=off` on the web deployment and/or worker host.
   - `/api/internal/kcie/evaluate` immediately returns `{ ok: true, status: "disabled" }`.
   - Any running worker skips `kcie_scan` and `kcie_evaluate` jobs cleanly without error.
2. Optionally set `AUTOPILOT_WORKER_ENABLED=off` or scale the remote worker container to `0`
   replicas; the worker drains its current job on `SIGTERM` and releases its lease.
