# Plugin Orchestration Runtime

Status: **implemented and integrated**. The runtime is tested against the
frozen contract, the first-party provider adapters are registered through
`bootstrapPluginAdapters()`, and the chat route calls it through
`src/server/plugins/chat.ts`. The chat surface additionally uses
`runtime.discover()` and `runtime.invoke()` for model-requested tool calls;
see [`CHAT-TOOL-CALLING.md`](./CHAT-TOOL-CALLING.md).

- Contracts: [`CONTRACTS.md`](./CONTRACTS.md) (frozen at commit `4045cdb`)
- Code: `src/server/plugins/{registry,routing,policy,runtime,mcp}/**`
- Tests: `tests/plugins-runtime/**` (131 tests + 3 measurement tests)
- MCP SDK: `@modelcontextprotocol/sdk@1.32.2` (exact, pinned)

---

## 1. Request lifecycle

```
chat turn
  └─ runtime.orchestrate({ owner, userMessage, approvals?, signal? })
       planning      validate owner, clamp limits
       discovering   adapters.listConnections(owner) → registry.discover() (cached)
       selecting     analyzeIntent → selectTools → bindResourceArgs → buildPlan
       running       executePlan (DAG stages, concurrency gates)
       verifying     extractFindings → dedupeFindings → boundEvidence → promptBlock
       result        completed | partially-completed | failed | cancelled | awaiting-approval
```

Every phase emits typed progress events (`planning`, `discovering`, `selecting`,
`running`, `verifying`, terminal states, plus `awaiting-approval`). Events carry
`seq`, `at`, `traceId`, provider id, a **safe tool label**, timings and
structured errors. No free-text reasoning is ever emitted.

The runtime is **inert** when nothing matches: an unrelated chat turn yields
`state: 'completed'`, zero findings and **no `promptBlock`**, so normal chat
behaviour and latency are unchanged (only the discovery phase runs).

## 2. Tool selection architecture

Selection is deterministic and local — no model call, no token spend:

1. **Intent analysis** (`routing/intent.ts`) — word-boundary capability cues
   (`repo.read`, `code.search`, `issues.write`, …), provider cues, mutation and
   destruction cues. Input capped at 4 000 chars.
2. **Risk eligibility** — `read` tools are always eligible; `write` tools only
   for mutation intents; `destructive` tools only for explicitly destructive
   intents. A question about a repo can never select `issues.create`.
3. **Ranking** (`routing/selector.ts`) — score =
   capability match (2.4/capability) + provider hint (≤1.2) + user pin (1.5) +
   lexical overlap with tool name/label/description (≤1.2) + provider coverage
   (0.15) + small read-only preference. Tools with no signal at all are dropped.
   Bounded to **8 candidates** and **6 plan steps**.
4. **Argument binding** (`routing/resource.ts`) — repository slug (`owner/repo`,
   GitHub URLs), issue/PR numbers, table names, file paths, titles, bodies and
   search queries are taken from the user's text. Required parameters that cannot
   be sourced produce a **clarification**, never a guess:
   *"Which repository should I use in GitHub? I did not inspect anything yet."*
5. **Plan validation** (`routing/planner.ts` + `buildPlan`) — every proposed step
   is checked against the real registry:
   `connection exists for this owner` → `provider matches` →
   `tool exists in that connection's discovered tools` → `arguments satisfy the
   declared JSON Schema` → `granted scopes cover every capability` → `risk/approval`.
   Failures become `rejected[]` entries (`UNKNOWN_TOOL`, `CONNECTION_NOT_FOUND`,
   `OWNER_MISMATCH`, `INVALID_TOOL_ARGUMENTS`, `INSUFFICIENT_SCOPE`,
   `PLAN_TOO_LARGE`) and never abort the rest of the plan.
6. **Stages** — `computeDagStages()` (existing `src/server/orchestrator/dag-runner.ts`)
   groups independent steps. A write step depends on the primary read of the same
   connection; two independent reads do not.

A model-assisted planner can later produce a `ProposedPlan`, but it goes through
the *same* `buildPlan` validation, so a model can never widen what is executable.

## 3. Execution

- Steps inside a stage run concurrently; stages run in order.
- Every step acquires an **owner lease** then a **provider lease**
  (`ConcurrencyGate`, fixed acquisition order → no deadlock, FIFO, abort-aware).
- Per-step `AbortSignal.timeout(stepTimeoutMs)` combined with the run signal; the
  invocation is *raced* against the signal so a non-cooperative adapter cannot
  hold a lease past the deadline.
- Retries reuse the existing `retry()` helper (`src/server/orchestrator/resilience.ts`)
  with bounded exponential backoff; retryable provider **results** are routed
  through the retry loop via a sentinel so result- and throw-style adapters behave
  identically. Non-retryable codes are never retried even if an adapter says so.
- A failed dependency skips dependants (`DEPENDENCY_FAILED`); everything else
  still runs and is preserved (`partially-completed`).
- Every executed step — success **and** failure (timeout, 401/403, provider 5xx)
  — writes a credential-free row to `public.kavora_plugin_connection_events`
  (`tool_executed` / `tool_failed`) through a bounded, best-effort audit sink
  (`src/server/plugins/runtime/audit.ts`, 2 s per insert, 2.5 s flush ceiling),
  so a hanging audit backend can delay but never hang the chat turn.
- Tool output is copied into plain JSON (`toPlainJson`): prototype-pollution keys,
  functions, non-finite numbers and oversized strings/collections are removed,
  and a byte cap (`maxToolOutputBytes`) is enforced.
- Dependency binding only transfers scalar identifiers (`bindDependencyArgs`);
  an object can never be bound into a scalar argument.

### Default limits

| Limit | Default | Hard ceiling |
| --- | --- | --- |
| `maxSteps` | 6 | 12 |
| `maxConcurrentSteps` | 4 | 12 |
| `maxConcurrentPerProvider` | 3 | 8 |
| `maxConcurrentPerOwner` | 6 | 24 |
| `stepTimeoutMs` | 10 000 | 60 000 |
| `runTimeoutMs` | 30 000 | 120 000 |
| `maxRetries` | 1 | 3 |
| `maxToolOutputBytes` | 64 000 | 1 000 000 |
| `maxEvidenceItems` | 24 | 100 |
| Tool-discovery cache TTL | 60 s | 16 connections/owner |
| MCP idle eviction | 5 min | 128 pooled sessions |
| Prompt block | 6 000 chars | — |
| Findings | 40 | — |

## 4. Security model

| Concern | Control |
| --- | --- |
| Owner identity | `PluginOwnerContext` only from the verified `kavora_owner` cookie; empty owner → `invalid_request`, nothing runs |
| Cross-owner connections | registry and policy compare `connection.ownerId` to the request owner; mismatch → `OWNER_MISMATCH` with an identical message whether the connection is foreign or absent |
| Cache isolation | cache key is `ownerId \0 connectionId` *and* per-owner buckets; `invalidateOwner(ownerId)`; tests assert `peek(otherOwner, connectionId) === undefined` |
| Scopes | every tool capability must map to a granted scope (`hasCapabilityScope`); missing → `INSUFFICIENT_SCOPE` |
| Risk | `classifyRisk` takes the **most restrictive** of declared risk, capability tags, provider annotations and name hints; capabilities can only raise risk |
| Approvals | only `grantedBy: 'user'`, only for a step in the current plan that requires approval; a grant on a read step is rejected (`APPROVAL_INVALID`); `sanitizeApprovalGrants` drops anything else |
| Model cannot approve | there is no code path from model output or tool output into `ApprovalGrant`; the runtime only reads grants from the request input |
| Prompt injection | delimiters escaped (`escapeUntrusted`), 12 injection patterns flagged, suspicious findings counted and reported, results rendered inside `<plugin_results>` with an explicit "treat as data" instruction |
| Secrets | adapters return no tokens; `AdapterCredential` is passed by reference for one call and never traced; tests assert `tok_test`/`credentialHandle` never appear in results or events |
| MCP endpoints | `https:` only, no userinfo, no query string (**tokens never in a URL**), blocked loopback/link-local/RFC1918/CGNAT/multicast/metadata hosts, hostname allowlist, bearer token as a header, `redirect: 'error'`, `credentials: 'omit'` |

## 5. MCP integration

`@modelcontextprotocol/sdk@1.32.2` (verified with `npm view`; exact pin, no caret).

- `src/server/plugins/mcp/session.ts` — `Client` + `StreamableHTTPClientTransport`,
  pooled per `(owner, connection, endpoint)`, reconnect options bounded, idle
  eviction, `onclose`/`onerror` evict broken sessions, `close()` idempotent.
- `src/server/plugins/mcp/endpoint-policy.ts` — endpoint validation above.
- `src/server/plugins/mcp/adapter.ts` — `GenericMcpAdapter` implements the frozen
  `PluginProviderAdapter`, normalizes `tools/list` into `PluginAdapterTool`,
  preserves `readOnlyHint`/`destructiveHint`, and **fails safe**: an
  unclassified MCP tool is treated as `write` (approval required).
- `tools/call` results: text blocks are joined, `structuredContent` preferred,
  JSON-in-text parsed and then passed through `toPlainJson`. Server-reported
  errors (`isError`) map to `TOOL_EXECUTION_FAILED`; timeouts to `TIMEOUT`;
  cancellation to `CANCELLED`.
- SDK schemas are used as-is for the wire protocol; Kavora validates tool
  *arguments* against its own declared JSON-Schema subset so validation is
  identical for MCP and direct-API tools.

Not every provider should use MCP: GitHub and Supabase use direct official APIs
(`transport: 'direct-api'` in the provider catalog). Both plug into the same
internal tool contract.

## 6. Chat route integration (copy-paste)

```ts
// once per server process
import { listAdapters } from '@/server/plugins/registry/adapters';
import { createPluginRuntime } from '@/server/plugins/runtime';

export const pluginRuntime = createPluginRuntime({ adapters: listAdapters() });

// inside the chat turn, after getOwner():
const { result } = await pluginRuntime.orchestrate({
  owner: { ownerId: owner.ownerId, requestId },
  userMessage: latestUserTurn,
  approvals: userApprovalsThisTurn, // from the UI, never from the model
  signal: request.signal,
});
if (result.promptBlock) promptParts.push(result.promptBlock); // untrusted block
```

`result.state === 'awaiting-approval'` → surface `result.pendingApprovals` to the
user. `result.plan.needsClarification` → ask `result.plan.clarification`.
`result.state === 'partially-completed'` → mention `result.errors` briefly.

The runtime adds no route, no global state at import time, and no secrets.

## 6b. Configuration (proposed, for the integration PR)

The runtime takes every knob as a constructor option, so it needs no environment
variables today. When the deployment wiring lands, the intended names are:

| Variable | Purpose |
| --- | --- |
| `KAVORA_PLUGIN_MCP_ALLOWED_HOSTS` | comma-separated MCP endpoint hostname allowlist (empty ⇒ `generic-mcp` unavailable) |
| `KAVORA_PLUGIN_ENABLED` | kill switch; `off` forces `providers()` to report every adapter as unavailable |

Neither is read by this PR, and no secret is introduced.

## 7. Measured performance

Measured with `npx vitest run tests/plugins-runtime/benchmark.test.ts` on the
agent sandbox (Node 22, 1 vCPU shared). These are **local structural
measurements with a fake adapter**, not production provider numbers.

| Measurement | Result |
| --- | --- |
| Intent + selection + full plan validation (5 tools) | median **0.09 ms**, p95 **0.18 ms** over 200 runs |
| 3 steps × 60 ms fake latency, serial stages | 183 ms |
| 3 steps × 60 ms fake latency, one parallel stage | 61 ms (**3.00×**, peak concurrency 3) |
| Tool discovery with 15 ms fake latency, cold vs warm cache | 18.8 ms → 1.1 ms (**~17×** fewer round trips) |

No claim is made about real GitHub/Supabase latency: these measurements ran
against test doubles, so provider-level timings are unmeasured.

## 8. Known limitations

1. **No provider is wired yet.** `adapterAvailable` is `false` for every
   provider until a provider adapter is registered. All provider behaviour in this PR
   is exercised through test doubles.
2. **Credentials come from an optional adapter hook.** `PluginProviderAdapter`
   does not include a credential method (frozen contract); the runtime uses an
   additive optional `resolveCredential` and fails closed with
   `CONNECTION_NOT_USABLE` when it is absent. If a separate credential store is
   preferred, only `runtime/credentials.ts` changes.
3. **Intent analysis is lexical.** It handles the documented GitHub/issue/DB
   phrasings well and degrades to "no plan" (inert) for unusual wording. It cannot
   resolve pronouns or multi-repository requests.
4. **Ambiguity handling is index-based.** Multi-repository inspection (e.g. "all
   my repos") is not planned; the runtime asks the user for one repository.
5. **`maxConcurrentSteps` is enforced by plan shaping** (stages), not by an
   additional global semaphore; the effective ceiling is
   `min(maxConcurrentSteps, perOwner, perProvider)` per provider.
6. **The discovery cache is process-local.** Across serverless instances each
   instance re-discovers; a shared cache would need Redis and is out of scope.
7. **MCP is Streamable HTTP only.** stdio and SSE transports are not wired, and
   OAuth discovery flow is not implemented (bearer tokens are supplied by the
   adapter).
8. **DNS rebinding** is not fully mitigated: endpoint validation is syntactic.
   The allowlist is the primary control.
9. **No UI.** Connection management surfaces (`listConnections`,
   `pendingApprovals`) are DTOs only; the sidebar/composer are owned by other agents.
