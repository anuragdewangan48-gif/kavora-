/**
 * KAVORA INTELLIGENCE RUNTIME — the facade.
 *
 * One turn, decided once:
 *
 *   understand → route → plan → execute → assemble evidence → brief the composer
 *
 * Design constraints that shape this file:
 *
 *  1. **The fast path stays fast.** `decideTurn` is pure and synchronous: no
 *     I/O, no LLM call, no timers. A greeting or a definition leaves it with a
 *     one-step plan and zero tool work, which is exactly what the engine did
 *     before KIR existed.
 *  2. **Nothing here replaces working infrastructure.** Retrieval is the
 *     existing `runWebSearch` / `readWebPages`; tools are the existing
 *     registry; verification stays in `@/lib/ai/reliability`.
 *  3. **A turn cannot claim more than it did.** The outcome carries the real
 *     execution state, and the composer turns a partial or ungrounded turn
 *     into an explicit caveat instead of a confident answer.
 *  4. **Everything is inspectable.** The decision object is serialisable, which
 *     is what makes the benchmark suite meaningful.
 */
import { runWebSearch } from '@/server/search/web-search';
import type { WebSource } from '@/types/web-search';
import { buildPlan, planStages, resetPlanCounter, toolSteps } from './plan';
import { buildEvidenceSet } from './evidence';
import { composeBrief, disclosureSentence, progressStagesFor } from './brief';
import { KirStateMachine, canTransition, defaultSearchRunner, executePlan } from './executor';
import { logKirTurn, recordKirTurn } from './observability';
import { selectRoute } from './registry';
import { shouldAutoRetrieve, understandTurn } from './understanding';
import { KIR_CLARIFICATIONS } from './contracts';
import type {
  KirDecision,
  KirEvidenceSet,
  KirExecutionOutcome,
  KirIntent,
  KirPlan,
  KirRouteDecision,
  KirRunOptions,
  KirTelemetry,
  KirTurnInput,
} from './contracts';

export function defaultEnv(key: string): string | undefined {
  return process.env[key];
}

export interface DecideTurnOptions {
  /** Estimated prompt tokens; defaults to a character/4 estimate. */
  estimatedPromptTokens?: number;
}

/**
 * Decide how the turn will be handled. Pure and synchronous — safe to call on
 * the request path before any provider work begins.
 */
export function decideTurn(input: KirTurnInput, options: DecideTurnOptions = {}): KirDecision {
  const intent = understandTurn(input);
  const route = selectRoute({
    intent,
    input: {
      env: input.env,
      allowServerProviders: input.allowServerProviders,
      extendedThinking: input.extendedThinking,
      modelId: input.modelId,
      pinSelectedModel: input.pinSelectedModel,
      providerConfig: input.providerConfig,
      searchConfigured: input.searchConfigured,
    },
    ...(options.estimatedPromptTokens !== undefined
      ? { estimatedPromptTokens: options.estimatedPromptTokens }
      : {}),
  });

  const tools = route.tools.filter((tool) => tool.tool !== 'web_search' || input.searchConfigured);
  const plan = buildPlan({ intent, route, tools });
  const autoRetrieval = shouldAutoRetrieve(intent, input);
  const retrievalQuery = intent.text;

  return {
    intent,
    route,
    plan,
    telemetry: telemetryFor({ intent, route, plan, requestId: requestIdFor() }),
    autoRetrieval,
    ...(retrievalQuery ? { retrievalQuery } : {}),
  };
}

/**
 * A turn id that is stable within a process and reveals nothing.
 *
 * The route already logs a client *class*, never a client id; KIR's request id
 * is a counter plus a timestamp so one failing turn can be traced across the
 * decision line and the completion line without linking it to a person.
 */
let requestSeq = 0;
function requestIdFor(): string {
  requestSeq += 1;
  return `kir_${Date.now().toString(36)}_${requestSeq.toString(36)}`;
}

/** Reset the request-id counter. Tests only. */
export function resetRuntimeCounters(): void {
  requestSeq = 0;
  resetPlanCounter();
}

function telemetryFor(input: {
  intent: KirIntent;
  route: KirRouteDecision;
  plan: KirPlan;
  requestId: string;
}): KirTelemetry {
  const primary = input.route.lanes[0];
  return {
    requestId: input.requestId,
    surface: 'chat',
    startedAt: new Date().toISOString(),
    intent: {
      category: input.intent.category,
      complexity: input.intent.complexity,
      ambiguity: input.intent.ambiguity,
      evidenceNeed: input.intent.evidenceNeed,
      signals: input.intent.signals,
    },
    route: {
      strategy: input.route.strategy,
      model: primary ? primary.model : null,
      provider: primary ? primary.provider : null,
      lanes: input.route.lanes.map((lane) => lane.id),
      tools: input.plan.steps
        .map((step) => step.tool)
        .filter((tool): tool is NonNullable<typeof tool> => Boolean(tool))
        .map((tool) => String(tool)),
      fallbacks: Math.max(0, input.route.lanes.length - 1),
      rationale: input.route.rationale,
    },
    plan: {
      steps: input.plan.steps.length,
      requiredSteps: input.plan.steps.filter((step) => step.required).length,
      toolCalls: toolSteps(input.plan).length,
      maxSteps: input.plan.budget.maxSteps,
    },
    execution: {
      attempted: 0,
      succeeded: 0,
      failed: 0,
      timedOut: 0,
      retries: 0,
      totalLatencyMs: 0,
    },
    evidence: {
      sources: 0,
      liveSources: 0,
      claimsChecked: 0,
      unsupported: 0,
      contradicted: 0,
    },
    completion: { state: 'PLANNED' },
  };
}

// ---------------------------------------------------------------------------
// Deterministic tool inputs
// ---------------------------------------------------------------------------

/**
 * Resolve the concrete input for each planned step.
 *
 * These are derived from the user's text by the same deterministic extractors
 * the engine already uses, never authored by a model: a tool call the runtime
 * cannot construct with confidence is simply not run.
 */
export function resolveStepInputs(
  intent: KirIntent,
  plan: KirPlan,
): Record<string, Record<string, unknown>> {
  const inputs: Record<string, Record<string, unknown>> = {};
  for (const step of toolSteps(plan)) {
    if (step.tool === 'calculate_and_verify') {
      const expression = extractArithmetic(intent.text);
      if (expression) {
        inputs[step.id] = { expression };
        continue;
      }
      const values = extractNumberList(intent.text);
      if (values) inputs[step.id] = { values };
    }
    if (step.tool === 'query_knowledge_index') {
      inputs[step.id] = { query: intent.text.slice(0, 240), limit: 3 };
    }
    if (step.tool === 'analyze_code_structure') {
      const code = extractCodeBlock(intent.text);
      if (code) inputs[step.id] = { code };
    }
    if (step.tool === 'fetch_live_intelligence') {
      inputs[step.id] = {
        query: intent.text.slice(0, 180),
        // The runtime never claims a live source it did not retrieve; the tool
        // falls back to labelled offline notes on its own.
        offlineOnly: false,
      };
    }
  }
  return inputs;
}

/** A bare arithmetic expression in the turn, e.g. "18.5% of 240" or "12 * 12". */
export function extractArithmetic(text: string): string | undefined {
  const percentOf = /(\d+(?:\.\d+)?)\s*%\s*of\s*(\d+(?:\.\d+)?)/i.exec(text);
  if (percentOf) return `(${percentOf[1]} / 100) * ${percentOf[2]}`;
  const bare = /(-?\d+(?:\.\d+)?(?:\s*[+\-*/^%]\s*-?\d+(?:\.\d+)?)+)/.exec(text);
  if (bare) return bare[1]!.replace(/\^/g, '**');
  return undefined;
}

/** A bracketed list of three or more numbers, for statistics/latency analysis. */
export function extractNumberList(text: string): number[] | undefined {
  const match = /\[\s*(-?\d+(?:\.\d+)?(?:\s*,\s*-?\d+(?:\.\d+)?){2,})\s*\]/.exec(text);
  if (!match) return undefined;
  const values = match[1]!.split(',').map((value) => Number(value.trim()));
  return values.every((value) => Number.isFinite(value)) ? values : undefined;
}

/** The first fenced code block, for static analysis. */
export function extractCodeBlock(text: string): string | undefined {
  const match = /```[^\n]*\n([\s\S]*?)```/.exec(text);
  const code = match?.[1]?.trim();
  return code && code.length > 0 ? code : undefined;
}

/** A user-shared URL, for page reading. */
export function extractSharedUrl(text: string): string | undefined {
  const match = /\bhttps?:\/\/[^\s<>"')\]]+/i.exec(text);
  return match ? match[0] : undefined;
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

/**
 * Remove any step whose concrete input could not be resolved.
 *
 * A tool the runtime cannot confidently construct an input for is not run: it
 * would either fail validation (wasting budget) or, worse, be invoked with a
 * guessed argument. The composer step is always kept.
 */
export function pruneUnrunnableSteps(
  plan: KirPlan,
  stepInputs: Record<string, Record<string, unknown>>,
): KirPlan {
  const runnable = plan.steps.filter((step) => {
    if (!step.tool) return true;
    if (step.tool === 'web_search' || step.tool === 'page_read') return true;
    return stepInputs[step.id] !== undefined;
  });
  const runnableIds = new Set(runnable.map((step) => step.id));
  const steps = runnable.map((step) => ({
    ...step,
    dependsOn: step.dependsOn.filter((dep) => runnableIds.has(dep)),
  }));
  return { ...plan, steps };
}

export interface KirTurnOutcome {
  decision: KirDecision;
  execution: KirExecutionOutcome;
  evidence: KirEvidenceSet;
  /** Text to append to this turn's existing system prompt. '' when nothing applies. */
  brief: string;
  /** Fixed sentence to stream before the answer, or null. */
  disclosure: string | null;
  /**
   * A complete, fixed answer the runtime can emit itself.
   *
   * Set only when the honest response is a single known sentence — currently the
   * clarification question for an ambiguous turn. Never model-authored, so it
   * cannot hallucinate an interpretation of what the user meant.
   */
  directAnswer: string | null;
  /** Status lines the UI may show while the work runs. */
  progress: string[];
  state: KirExecutionOutcome['state'];
  telemetry: KirTelemetry;
}

export interface RunKirTurnOptions extends DecideTurnOptions {
  run?: KirRunOptions;
  /** Skip execution entirely, for a pure decision (used by the fast path). */
  decisionOnly?: boolean;
  /** Sink for the single structured log line; defaults to console.info. */
  logSink?: (line: string) => void;
}

/**
 * Run a full KIR turn: decide, execute the plan, assemble evidence and produce
 * the composition brief.
 *
 * Tool failures never throw. A failed *required* step yields `PARTIAL` with a
 * disclosure sentence, which is the honest outcome; a failed optional step is
 * simply absent from the brief.
 */
/**
 * The outcome of a turn that needs no tool work at all.
 *
 * Kept separate so the engine can obtain it **without an `await`**: a plain
 * question must reach the provider on the same tick it does today, so the
 * runtime cannot insert even one microtask of latency ahead of the fetch.
 */
function immediateOutcome(
  input: KirTurnInput,
  decision: KirDecision,
  options: RunKirTurnOptions,
): KirTurnOutcome {
  const ambiguous = decision.intent.ambiguity === 'needs_clarification';
  const telemetry: KirTelemetry = {
    ...decision.telemetry,
    execution: {
      ...decision.telemetry.execution,
      totalLatencyMs: 0,
    },
    completion: { state: 'COMPLETED' },
  };
  recordKirTurn({ telemetry, autoRetrieval: false });
  logKirTurn(telemetry, options.logSink);
  return {
    decision,
    execution: {
      results: [],
      sources: [],
      pages: [],
      state: 'COMPLETED',
      cancelled: false,
      failureReasons: [],
    },
    evidence: emptyEvidence(input.latestUserText),
    brief: ambiguous
      ? ''
      : composeBrief({ intent: decision.intent, route: decision.route, plan: decision.plan }),
    disclosure: null,
    directAnswer: ambiguous
      ? KIR_CLARIFICATIONS[decision.intent.ambiguityReason ?? 'action']
      : null,
    progress: [],
    state: 'COMPLETED',
    telemetry,
  };
}

/**
 * The synchronous part of a turn: a decision, and — when no tool is planned —
 * the complete outcome.
 *
 * Returns `null` when the turn needs execution, which is the caller's signal to
 * await {@link runKirTurn}. Every branch here is pure computation, so the fast
 * path costs a regex pass rather than a network round trip.
 */
export interface KirPreparedTurn {
  decision: KirDecision;
  /** The plan after unrunnable steps were pruned. */
  plan: KirPlan;
  /** Concrete tool inputs, resolved deterministically from the turn's text. */
  stepInputs: Record<string, Record<string, unknown>>;
  /** Set when the turn is complete without any tool work. */
  outcome: KirTurnOutcome | null;
}

/**
 * Prepare a turn: decide once, then either finish it or hand the decision to the
 * executor. Calling this instead of `runKirTurn` is how the engine keeps a plain
 * question on the synchronous fast path.
 */
export function prepareKirTurn(
  input: KirTurnInput,
  options: RunKirTurnOptions = {},
): KirPreparedTurn {
  const decision = decideTurn(input, options);
  // A step whose input cannot be constructed from the user's own words is not
  // run, so the decision that matters here is the *pruned* plan: a coding turn
  // with no code block to analyse is a plain answer, and must stay one.
  const stepInputs = resolveStepInputs(decision.intent, decision.plan);
  const plan = pruneUnrunnableSteps(decision.plan, stepInputs);
  // An ambiguous turn is answered with one fixed question and nothing else: no
  // tools, no provider call, no invented interpretation of what was meant.
  const immediate =
    decision.intent.ambiguity === 'needs_clarification' ||
    options.decisionOnly === true ||
    toolSteps(plan).length === 0;
  return {
    decision,
    plan,
    stepInputs,
    outcome: immediate ? immediateOutcome(input, decision, options) : null,
  };
}

/** Convenience wrapper: the finished outcome, or `null` when execution is needed. */
export function runKirTurnSync(
  input: KirTurnInput,
  options: RunKirTurnOptions = {},
): KirTurnOutcome | null {
  return prepareKirTurn(input, options).outcome;
}

export async function runKirTurn(
  input: KirTurnInput,
  options: RunKirTurnOptions = {},
): Promise<KirTurnOutcome> {
  const prepared = prepareKirTurn(input, options);
  if (prepared.outcome) return prepared.outcome;
  return executeKirDecision(input, prepared.decision, {
    ...options,
    stepInputs: prepared.stepInputs,
  });
}

/**
 * Execute an already-made decision.
 *
 * Separating the decision from its execution is what lets the engine decide
 * early (so a turn can be promoted into the grounded path) but run tools only
 * once the turn is known to be answerable — a turn that must end in a typed
 * provider error never spends a search budget first.
 */
export async function executeKirDecision(
  input: KirTurnInput,
  decision: KirDecision,
  options: RunKirTurnOptions & { stepInputs?: Record<string, Record<string, unknown>> } = {},
): Promise<KirTurnOutcome> {
  const run = options.run ?? {};

  const stepInputs = options.stepInputs ?? resolveStepInputs(decision.intent, decision.plan);
  const plan = pruneUnrunnableSteps(decision.plan, stepInputs);
  const search = run.search ?? defaultSearchRunner(run);
  const startedAt = (run.now ?? Date.now)();

  const execution = await executePlan({
    plan,
    run: { ...run, search },
    stepInputs,
    query: decision.retrievalQuery ?? decision.intent.text,
  });

  const liveIntelligence = execution.results
    .filter(
      (result) =>
        result.capabilityId === 'tool:fetch_live_intelligence' && result.status === 'succeeded',
    )
    .map((result) => result.output)
    .filter((output): output is NonNullable<typeof output> =>
      Boolean(output),
    ) as import('@/server/tools/live-intelligence').LiveIntelligenceResult[];

  const evidence = buildEvidenceSet({
    intent: decision.intent,
    query: decision.retrievalQuery ?? decision.intent.text,
    outcome: execution,
    liveIntelligence,
    ...(run.now ? { now: new Date(run.now()) } : {}),
  });

  const cancelled = execution.cancelled || Boolean(run.signal?.aborted);
  // Walk the real lifecycle to its terminal state instead of reporting the
  // mid-flight state: the answer text is assembled from results that are already
  // confirmed, so VERIFYING → COMPOSING → COMPLETED/PARTIAL is accurate here.
  const state = advanceToTerminal({
    executed: execution.state,
    cancelled,
  });
  const brief = cancelled
    ? ''
    : composeBrief({ intent: decision.intent, route: decision.route, plan, evidence });
  // A cancelled turn gets no caveat sentence (it is not an answer); a turn whose
  // required work failed, or whose evidence is unusable, gets exactly one.
  const disclosure = cancelled
    ? null
    : (disclosureSentence({ intent: decision.intent, evidence, cancelled }) ??
      (state === 'PARTIAL' && decision.intent.evidenceNeed !== 'none'
        ? 'I could not complete every source check for this answer, so parts of it may be incomplete.'
        : null));

  const telemetry: KirTelemetry = {
    ...decision.telemetry,
    plan: {
      ...decision.telemetry.plan,
      steps: plan.steps.length,
      toolCalls: toolSteps(plan).length,
    },
    execution: {
      attempted: execution.results.length,
      succeeded: execution.results.filter((result) => result.status === 'succeeded').length,
      failed: execution.results.filter((result) => result.status === 'failed').length,
      timedOut: execution.results.filter((result) => result.status === 'timed_out').length,
      retries: execution.results.reduce(
        (total, result) => total + Math.max(0, result.attempts - 1),
        0,
      ),
      totalLatencyMs: Math.max(0, (run.now ?? Date.now)() - startedAt),
    },
    evidence: {
      sources: evidence.sources.length,
      liveSources: evidence.live ? evidence.sources.length : 0,
      claimsChecked: evidence.claims.length,
      unsupported: evidence.claims.filter((claim) => claim.support === 'unsupported').length,
      contradicted: evidence.claims.filter((claim) => claim.support === 'contradicted').length,
    },
    completion: {
      state,
      ...(execution.failureReasons.length > 0
        ? { failureReason: execution.failureReasons[0] }
        : {}),
    },
  };

  recordKirTurn({ telemetry, outcome: execution, autoRetrieval: decision.autoRetrieval });
  logKirTurn(telemetry, options.logSink);

  return {
    decision,
    execution,
    evidence,
    brief,
    disclosure,
    directAnswer: null,
    progress: progressStagesFor(decision.route, plan).map((stage) => stage),
    state,
    telemetry,
  };
}

/**
 * Advance the post-execution lifecycle to its terminal state.
 *
 * The transition table rejects illegal edges, so this cannot silently skip a
 * step: an unexpected state throws rather than reporting half-finished work as
 * complete.
 */
function advanceToTerminal(input: {
  executed: import('./contracts').KirExecutionState;
  cancelled: boolean;
}): import('./contracts').KirExecutionState {
  const machine = new KirStateMachine();
  // Reconstruct the prefix the executor already walked.
  machine.transition('UNDERSTOOD');
  machine.transition('ROUTED');
  machine.transition('PLANNED');
  machine.transition('EXECUTING');
  // The executor reports PARTIAL directly when required work failed; there is
  // nothing further to compose in that case, so it is already terminal.
  if (input.executed === 'PARTIAL') {
    machine.transition('PARTIAL');
    return machine.state;
  }
  machine.transition(input.executed);
  if (input.cancelled) {
    if (canTransition(machine.state, 'CANCELLED')) machine.transition('CANCELLED');
    return machine.state;
  }
  machine.transition('COMPOSING');
  machine.transition('COMPLETED');
  return machine.state;
}

function emptyEvidence(query: string): KirEvidenceSet {
  return {
    query,
    sources: [],
    claims: [],
    conflicts: [],
    live: false,
    empty: true,
    groundingScore: 0,
  };
}

/** Retrieval runner used when the runtime, not the user, decides to search. */
export async function defaultRuntimeSearch(
  query: string,
  run: KirRunOptions = {},
): Promise<{ ok: true; sources: WebSource[] } | { ok: false; code: string }> {
  const outcome = await runWebSearch(query, {
    ...(run.signal ? { signal: run.signal } : {}),
    ...(run.fetchImpl ? { fetchImpl: run.fetchImpl } : {}),
  });
  if (!outcome.ok) return { ok: false, code: outcome.code };
  return { ok: true, sources: outcome.sources };
}

/** Re-exported so the engine and benchmarks share one entry point. */
export { planStages };
