# Kavora Intelligence Runtime (KIR) — Engineering Report

**Branch:** `arena/438517f2-kavora` (base `646bea5`)
**Date:** 2026-12-14
**Scope:** A unified, evidence-aware, tool-using runtime wired into ordinary chat.

---

## 1. Status at a glance

| Area | State | Evidence |
| --- | --- | --- |
| Cognitive Understanding Engine | **Implemented + tested** | `tests/kir-understanding.test.ts` (17) |
| Dynamic Intelligence Router | **Implemented + tested** | `tests/kir-understanding.test.ts`, benchmark categories `routing` / `model_selection` |
| Adaptive Planning & Execution | **Implemented + tested** | `tests/kir-execution.test.ts` (23), benchmark `tool_execution` |
| Evidence Intelligence | **Implemented + tested** | `tests/kir-execution.test.ts`, benchmark `evidence` |
| Answer Intelligence / Composition | **Implemented (extends existing engine) + tested** | `tests/kir-execution.test.ts`, `tests/kir-route-integration.test.ts`, benchmark `answer_quality` |
| Observability & Evaluation | **Implemented + tested** | `tests/kir-execution.test.ts` privacy cases, benchmark `security` |
| Permissions & Security | **Implemented + tested** (read-only tools only) | benchmark `security` (6/6) |
| Normal-chat integration | **Implemented + tested against real route** | `tests/kir-route-integration.test.ts` (7) |
| Benchmark suite | **Implemented, all categories 100** | `tests/kir-benchmark.test.ts` (9) |
| Rollout flag + fallback | **Implemented + tested** | `KAVORA_KIR=off` case in route-integration |

**Not implemented / deliberately out of scope:** nothing in this build writes, sends, deletes, purchases, or migrates anything. There is no connector-backed mutation path, no database migration, and no new API route (per `AGENTS.md`). See §8.

---

## 2. Architecture

The runtime is a pipeline of six pure-ish engines with one execution point, wrapped by a facade in `src/lib/ai/kir/runtime.ts`:

```
understandTurn        → KirIntent           (deterministic, no I/O, no LLM)
selectRoute           → KirRouteDecision    (typed capability registry)
buildPlan             → KirPlan             (direct | single_tool | multi_step)
executePlan           → KirExecutionOutcome (bounded, cancellable, retried)
buildEvidenceSet      → KirEvidenceSet      (real sources, claim↔evidence)
composeBrief          → prompt addendum     (no duplicate system prompt)
```

### 2.1 The single execution point (the important design decision)

KIR decides **early** but executes **late**:

1. `decideTurn` runs at the top of a turn — pure, ~0.03 ms — so the engine knows whether to promote the turn into its grounded path *before* it builds the provider chain.
2. `prepareKirTurn` resolves and prunes the plan synchronously and returns a finished outcome when there is nothing to execute (plain question, definition, clarification).
3. `executeKirDecision` runs later, only once the turn is known to be answerable — after the typed-provider-error guards.

This split was forced by two real regressions found during integration, both of which are now permanent tests:

- **A deferred promise is latency.** Awaiting a runtime that has nothing to do inserted a microtask ahead of the provider `fetch`, which changed the observable request ordering for ordinary chat (`tests/api-chat.test.ts` → "streams using payload configuration"). The fast path is now synchronous and the provider call happens on the same tick as before.
- **A turn that cannot be answered must not spend budget.** A Think-longer turn with no reasoning-capable lane ends in a typed `reasoning_unavailable` error. Running retrieval first spent a real outbound request (and a search budget unit) on a turn that could never use it. Tools now run only after that guard.

### 2.2 Files created

| File | Lines | Contents |
| --- | --- | --- |
| `src/lib/ai/kir/contracts.ts` | 463 | All types, state machine transitions, budgets, fixed user-facing strings |
| `src/lib/ai/kir/understanding.ts` | 363 | Engine 1: intent, category, complexity, ambiguity, freshness, risk, permissions |
| `src/lib/ai/kir/registry.ts` | 587 | Engine 2: capability registry derived from the real `providers` map + tool registry |
| `src/lib/ai/kir/plan.ts` | 202 | Engine 3 (planning half): plan shapes, approval predicate, budgets |
| `src/lib/ai/kir/executor.ts` | 471 | Engine 3 (execution half): dependency-aware executor, retry, timeout, cancel |
| `src/lib/ai/kir/tool-output.ts` | 103 | Narrowing/validation of tool output before it can become evidence |
| `src/lib/ai/kir/evidence.ts` | 395 | Engine 4: evidence set, claim extraction, claim judging, caveats, draft audit |
| `src/lib/ai/kir/brief.ts` | 170 | Engine 5: composition brief, disclosure sentences, progress vocabulary |
| `src/lib/ai/kir/observability.ts` | 188 | Engine 6: privacy-scoped telemetry, aggregation, metrics snapshot |
| `src/lib/ai/kir/runtime.ts` | 561 | Facade: decide / prepare / execute / assemble |
| `src/lib/ai/kir/index.ts` | 70 | The only public surface |
| `src/lib/ai/kir/bench/fixtures.ts` | 351 | Deterministic fixtures for categories A–F |
| `src/lib/ai/kir/bench/runner.ts` | 656 | Scorers + report builder |
| `tests/kir-understanding.test.ts` | 298 | 17 tests |
| `tests/kir-execution.test.ts` | 483 | 23 tests |
| `tests/kir-benchmark.test.ts` | 301 | 9 tests (7 category reports + 2 policy assertions) |
| `tests/kir-route-integration.test.ts` | 278 | 7 tests against the real `POST` handler |

### 2.3 Files modified

| File | Change |
| --- | --- |
| `src/app/api/chat/route.ts` | `isIntelligenceRuntimeEnabled()` (flag), `kirEnabled` gate, `intelligenceRuntime` passed to both `createChatStream` calls. +28 lines. |
| `src/lib/ai/engine.ts` | `buildKirTurnInput`, `mergeKirGrounding`, decide→prepare→execute wiring, deferred progress lines, KIR tools as trusted evidence for the reliability snapshot, clarification short-circuit. +299/−10. |

### 2.4 Reused (not duplicated)

Deliberately **not** rewritten. KIR composes these:

- `runWebSearch`, `readWebPages` — retrieval (Engine 4 does not fetch anything itself)
- `executeServerTool` / `src/server/tools/tool-registry.ts` — the four read-only server tools
- `src/lib/research/evidence-quality.ts` — `rankSearchEvidence`, `scoreFreshness`, `detectSourceConflicts`, `sanitizeUntrustedSnippet`, `extractDomain`
- `src/lib/ai/reliability/*` — Answer Reliability Engine (`decideReliability`, `verifyAnswer`, `deterministicCorrect`) — extended, not replaced
- `src/lib/ai/speed-router.ts`, `model-router.ts` — existing speed/tier planning
- `src/lib/ai/provider-client.ts` `providers` registry — the capability registry is *derived* from it, so it cannot drift
- `src/lib/ai/untrusted-content.ts` — untrusted-text fencing
- Streaming contract, `ChatStreamEvent`, the existing `reasoning` frame and fixed progress strings

No new dependency was added.

---

## 3. Exact commands and real results

All run from `/home/user/kavora-`.

```
npx tsc --noEmit                       → exit 0, no output
npx eslint src/lib/ai/kir src/lib/ai/engine.ts src/app/api/chat/route.ts
                                       → 0 errors, 1 warning
                                         (pre-existing: unused `sanitizePlainText` import in engine.ts)
npm run build                          → exit 0, 60+ routes compiled, no warnings
```

Focused tests (never the full suite, per instruction):

```
npx vitest run tests/kir-understanding.test.ts tests/kir-execution.test.ts \
               tests/kir-benchmark.test.ts tests/kir-route-integration.test.ts
                → Test Files 4 passed (4) | Tests 56 passed (56)

npx vitest run $(grep -rl "api/chat/route\|@/lib/ai/engine\|createChatStream" tests/)
                → Test Files 33 passed (33) | Tests 411 passed (411)
                  (the mechanically-derived set of every test that imports the
                   route or the engine — not a hand-picked subset)
```

Baseline before this work: 4 files / 62 tests green.

CI gate parity (`npm run lint`, `tsc`, `vitest`, `build`): lint has 4 warnings now vs 7 on the base commit, 0 errors; typecheck and build clean.

### 3.1 Benchmark report (deterministic, no keys, no network)

```
[kir-benchmark] intent=100/100 (10/10)
                routing=100/100 (8/8)
                model_selection=100/100 (3/3)
                tool_execution=100/100 (6/6)
                evidence=100/100 (5/5)
                answer_quality=100/100 (4/4)
                security=100/100 (6/6)
                overall=100
```

Progression during development: `70 / 100 / 33 / 0 / 80 / 100 / 100` → … → `100` everywhere. Each category is `floor(passed/total*100)`; `overall = min(categories)`, so the report cannot hide a weak category. The report test asserts every category is 100 **and** that the overall equals the weakest category. No assertion was weakened to reach 100 — two were made stricter (§6).

---

## 4. Behaviour: what actually changes for a user

Everything below was verified against the real `POST` handler with `fetch` stubbed (`tests/kir-route-integration.test.ts`), not against a mock of the runtime.

| Turn | Before | Now |
| --- | --- | --- |
| "What is the latest release of X?" | answered from memory, or the user had to press Search | auto-promoted to the existing grounded Tavily path; streams the normal `search` frame; no duplicate search if the user *did* press Search |
| "What is a binary search tree?" | answered directly | unchanged — no search, no tools |
| "Is Java better?" | model guesses an interpretation | one fixed clarifying question, **zero** `fetch` calls, `COMPLETED` |
| "What is 18.5% of 240?" | model may hash the arithmetic | calculator runs, `44.4` is injected as verified evidence and into the prompt as `calculate_and_verify` |
| A dedicated GitHub review | own path | unchanged — KIR is disabled for it |
| `KAVORA_KIR=off` | — | identical to pre-KIR behaviour; `getKirMetricsSnapshot().turns === 0` |

### Latency observations (measured, 2000 iterations per case)

| Turn | `decideTurn` | `prepareKirTurn` (sync fast path) |
| --- | --- | --- |
| "Hello there!" | 0.041 ms | 0.073 ms |
| "What is a binary search tree?" | 0.029 ms | 0.063 ms |
| "What is the latest version of Node.js?" | 0.039 ms | 0.040 ms |
| "What is 18.5% of 240?" | 0.040 ms | 0.027 ms |
| "Design a multi-region payment system." | 0.023 ms | 0.030 ms |

Sub-0.1 ms, ~1,000–30,000× below a single provider round trip. The runtime adds **no** LLM call on any path — classification, routing, planning, claim judging and evidence assembly are all deterministic. A promoted search turn costs exactly what a user-initiated Web Search turn already cost; no extra provider call is made for it.

---

## 5. Security posture

Implemented and asserted (`security=6/6` in the benchmark, plus the execution-suite privacy cases):

- **Read-only by default, structurally.** `isAutoApproved` is an allow-list of the six side-effect-free capabilities. A capability outside that list forces `APPROVAL_REQUIRED`. Nothing in the registry writes, sends or spends, so there is no mutation path to authorise at all.
- **Tool output is untrusted data.** `fetch_live_intelligence` and page text are marked `untrusted`, fenced, and can never be executed as instructions. They are evidence to be judged, not directives.
- **No fabricated sources.** URLs, titles and dates come only from real retrieval results; `buildEvidenceSet` drops anything without an absolute URL, and the existing correction pass strips ungrounded links.
- **Argument validation before invocation.** Tool inputs are constructed deterministically from the user's own text by regex extractors, validated against the tool's schema; a step whose input cannot be constructed is **pruned, never guessed** (`pruneUnrunnableSteps`).
- **Bounded execution.** Max steps, max tool calls (1), per-tool timeout capped at 15 s, one retry for network tools and none for deterministic ones, `AbortSignal` threaded through, `CANCELLED` short-circuit. No unrestricted agent loop.
- **Privacy-scoped telemetry.** `KirTelemetry` has no field for message content, query text, URL, token or key. Every string is validated against `/^[a-zA-Z0-9_.:-]{1,96}$/`; a hostile `requestId` is sanitised to `null`. A test plants a secret and asserts it never appears in the log line.
- **Rate limits and budgets are inherited**, not bypassed: KIR runs *inside* a turn that already passed the chat limiter, and a promoted search goes through the existing `webSearchRateLimiter`.
- **Flagged and reversible.** `KAVORA_KIR` defaults on; `off|false|0|disabled` restores the previous behaviour exactly.

### Known limitations (honest list)

- **Prompt injection is mitigated, not solved.** Retrieved text is fenced and labelled untrusted, and the composer is instructed that it is data. A sufficiently adversarial page can still bias an answer. There is no separate classifier, by design (it would add an LLM call to every grounded turn).
- **Numeric claim auditing is strict, by choice.** A claim whose numbers appear in no source is `unsupported`, which means a correct-but-uncited detail can be downgraded. This is the safe direction; it is not free.
- **Cross-source contradiction detection is shallow** — shared subject terms plus one side negated. It catches real conflicts and misses subtler ones.
- **The zero-result behaviour of the calculator** on malformed expressions surfaces as a failed step → `PARTIAL`, not a repair attempt.

---

## 6. Bugs found and fixed during integration

Each of these was caught by a *pre-existing* test or by adversarial reasoning, and each is now pinned:

1. **Async fast path changed request ordering.** Awaiting a no-op runtime deferred the provider `fetch` by a microtask. Fixed by splitting `prepareKirTurn` (sync) from `executeKirDecision` (async).
2. **Budget spent on an unanswerable turn.** A Think-longer turn with no reasoning lane ran retrieval before failing. Fixed by executing tools only after the provider-capability guards.
3. **`fetch_live_intelligence` fired without a search.** It is the *fallback to* a search; alone it turned a design question into an outbound request for a page about the question's own wording. Now selected only when a search was selected.
4. **Coding turns spent a knowledge-index lookup.** Removed; the index does not cover a user's own source.
5. **Coding turns whose input could not be built still planned a step.** Fixed by resolving and pruning before the "is there work to do?" decision.
6. **Verified computation was reported as unverified.** A correct `44.4` from the calculator was flagged `missing_evidence` and handed to the correction pass, which replaced it. KIR's trusted (non-untrusted) tool results are now first-class evidence for the reliability snapshot.
7. **KIR progress lines leaked into typed-error turns.** Progress is now deferred until the turn is known to answer.
8. **An attached image was answered with a clarifying question.** "What is on this whiteboard?" is deictic, and the pronoun rule flagged it — but the whiteboard *was* the attachment. KIR asked which file instead of reading the one supplied, so an image turn produced a question and no provider call at all. Caught by a pre-existing test (`tests/chat-attachments-pipeline.test.tsx`) that CI runs and my focused runs had not. Fixed with an `hasAttachments` guard in `detectAmbiguity`; the same words with nothing attached are still clarified. Regression test added to `tests/kir-understanding.test.ts`.

**Process lesson (worth stating plainly):** that bug was found by CI, not by my focused test runs. My selection of "related" test files was drawn from my own list of what I had changed, so it contained exactly the files I expected to be affected — a closed loop. The check that actually works is mechanical: grep the test tree for imports of `@/app/api/chat/route` and `@/lib/ai/engine` and run **every** hit (33 files / 411 tests), not a hand-picked subset.

Two assertions were **strengthened**, not weakened, while fixing the above: a claim whose numbers match no source must be `unsupported` (shared wording alone scored `weakly_supported` before), and the failing-deadline case must be `timed_out`, not `cancelled`.

---

## 7. State machine

```
RECEIVED → UNDERSTOOD → ROUTED → PLANNED → { APPROVAL_REQUIRED | EXECUTING | COMPOSING | PARTIAL | FAILED | CANCELLED }
                                   APPROVAL_REQUIRED → EXECUTING | CANCELLED
                                   EXECUTING → VERIFYING | PARTIAL | FAILED | CANCELLED
                                   VERIFYING → COMPOSING | PARTIAL | FAILED | CANCELLED
                                   COMPOSING → COMPLETED | PARTIAL | FAILED | CANCELLED
COMPLETED / PARTIAL / FAILED / CANCELLED are terminal
```

Every transition is validated by `canTransition`; an illegal one throws. `PARTIAL` is terminal because there is nothing left to compose. Completion is never reported before the result is confirmed: a turn with an unconfirmed required step cannot reach `COMPLETED`, and the composer receives an explicit disclosure sentence instead of a confident answer.

---

## 8. Incomplete features and blockers

| Item | State | Note |
| --- | --- | --- |
| Live-model routing for the *answer* model | **Partial (by design)** | KIR records its preferred model in telemetry but the existing speed-router still chooses the answering lane. Switching the composer's model on KIR's recommendation would be an incompatible behaviour change and needs its own validation. |
| LLM-as-judge scoring | **Planned** | The benchmark is fully deterministic. A judge is supplementary only, and would be non-deterministic — so it is deliberately absent rather than unproven. |
| Connected-app (plugin) turns | **Intentionally excluded** | KIR is disabled when a turn carries plugin tools or a repository review, so those paths keep their own execution exactly. |
| Approval UI | **Not built** | `APPROVAL_REQUIRED` exists in the state machine and the plan, but no capability currently triggers it, so there is no surface to build against. Adding one without a mutating tool would be dead UI. |
| Production DB migrations | **None** | Nothing in KIR persists to a database. |
| E2E/browser verification | **Not run** | Out of scope per the focused-testing constraint; the route-level integration tests exercise the real handler. |

**No blockers.** Nothing required to merge is missing.

---

## 9. Top remaining weaknesses

Sorted by how likely they are to matter in production:

1. **Routing preference is advisory, not authoritative.** The registry can say "vision needs a vision model", but the answering lane is still chosen by the existing speed router. The two agree today because both derive from `providers`; they could diverge.
2. **Ambiguity detection is conservative and hand-tuned.** "Is Java better?" asks for clarification; a near-identical phrasing with more context answers directly. This is a regex + heuristic system, not a classifier, and will have blind spots. The failure mode is a slightly over-eager clarifying question, which is the safer direction.
3. **Evidence quality inherits from retrieval.** If Tavily returns weak sources, KIR labels the answer as weakly supported rather than manufacturing confidence — but the answer is still built on weak sources.
4. **Auto-promotion has no per-turn cost telemetry in the UI.** The status line says "Searching authoritative sources…"; it does not say how many searches ran.
5. **`overall = min(category)` is harsh.** It is deliberate (a security failure should not be averaged away), but it means one weak category hides otherwise strong ones in the single headline number. The full per-category breakdown is always printed.

---

## 10. How to verify this yourself

```bash
npx tsc --noEmit
npx eslint src/lib/ai/kir src/lib/ai/engine.ts src/app/api/chat/route.ts
npx vitest run tests/kir-understanding.test.ts tests/kir-execution.test.ts \
               tests/kir-benchmark.test.ts tests/kir-route-integration.test.ts
npm run build
```

The benchmark prints its per-category report to stdout; read it rather than trusting the pass/fail. To see the pre-KIR behaviour, run any of the above with `KAVORA_KIR=off`.
