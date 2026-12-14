/**
 * ENGINE 3 — Execution.
 *
 * Runs a KIR plan against the *existing* server tools. This module adds no new
 * outbound capability: every tool it can call is already registered in
 * `src/server/tools/tool-registry.ts` or already used by the chat engine for
 * web search and page reading. What it adds is the discipline around them:
 *
 *  - a validated state machine (`KIR_STATE_TRANSITIONS`) instead of ad-hoc
 *    flags, so a turn cannot report COMPLETED before its work is confirmed;
 *  - bounded retries that never retry a deterministic failure;
 *  - a wall-clock budget, cancellation, and per-step timeouts;
 *  - validated inputs and validated outputs before anything becomes evidence;
 *  - partial results that are labelled as partial instead of being presented
 *    as a complete answer.
 */
import {
  executeServerTool,
  type ServerToolName,
  type ToolExecutionResult,
} from '@/server/tools/tool-registry';
import { readWebPages, extractPageUrls, type PageReadBatch, type PageReader } from '@/server/search/page-reader';
import { queryFromUserContent, runWebSearch } from '@/server/search/web-search';
import type { WebSource } from '@/types/web-search';
import { narrowToolOutput } from './tool-output';
import { KIR_STATE_TRANSITIONS } from './contracts';
import type {
  KirExecutionOutcome,
  KirExecutionState,
  KirPlan,
  KirPlanStep,
  KirRunOptions,
  KirStepResult,
  KirStepStatus,
} from './contracts';

// ---------------------------------------------------------------------------
// State machine
// ---------------------------------------------------------------------------

/**
 * A tiny, validated transition tracker. Every illegal transition throws instead
 * of quietly leaving the turn in a half-finished state.
 */
export class KirStateMachine {
  private current: KirExecutionState = 'RECEIVED';
  private readonly history: KirExecutionState[] = ['RECEIVED'];

  get state(): KirExecutionState {
    return this.current;
  }

  get trail(): readonly KirExecutionState[] {
    return this.history;
  }

  transition(next: KirExecutionState): KirExecutionState {
    const allowed = KIR_STATE_TRANSITIONS[this.current] ?? [];
    if (!allowed.includes(next)) {
      throw new Error(`Illegal KIR transition ${this.current} → ${next}.`);
    }
    this.current = next;
    this.history.push(next);
    return next;
  }
}

export function canTransition(from: KirExecutionState, to: KirExecutionState): boolean {
  return KIR_STATE_TRANSITIONS[from]?.includes(to) ?? false;
}

// ---------------------------------------------------------------------------
// Tool dispatch
// ---------------------------------------------------------------------------

const NETWORK_TIMEOUT_CODE = 'tool_timeout';
const CANCELLED_CODE = 'cancelled';

function fixedFailureMessage(tool: string, status: KirStepStatus): string {
  if (status === 'timed_out') return `The ${tool.replaceAll('_', ' ')} check timed out.`;
  if (status === 'cancelled') return `The ${tool.replaceAll('_', ' ')} check was cancelled.`;
  return `The ${tool.replaceAll('_', ' ')} check could not be completed.`;
}

/** Race one promise against a timeout and the turn's abort signal. */
async function withDeadline<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  outer: AbortSignal | undefined,
): Promise<{ ok: true; value: T } | { ok: false; status: KirStepStatus }> {
  const controller = new AbortController();
  const combined = outer ? AbortSignal.any([outer, controller.signal]) : controller.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  // Distinguishes our own deadline from a caller abort: both surface as an
  // AbortError on the shared signal, but only one is a timeout.
  let timedOut = false;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new DOMException('KIR step budget exceeded.', 'TimeoutError'));
        reject(new DOMException('KIR step budget exceeded.', 'TimeoutError'));
      }, Math.max(1, timeoutMs));
      (timer as { unref?: () => void }).unref?.();
    });
    const aborted = new Promise<never>((_resolve, reject) => {
      const onAbort = () => reject(new DOMException('KIR turn cancelled.', 'AbortError'));
      if (combined.aborted) {
        onAbort();
        return;
      }
      combined.addEventListener('abort', onAbort, { once: true });
    });
    void aborted.catch(() => undefined);
    const value = await Promise.race([run(combined), timeout, aborted]);
    settled = true;
    return { ok: true, value };
  } catch (error) {
    if (settled) throw error;
    if (timedOut) return { ok: false, status: 'timed_out' };
    if (outer?.aborted) return { ok: false, status: 'cancelled' };
    if (error instanceof DOMException && error.name === 'AbortError') {
      return { ok: false, status: 'cancelled' };
    }
    return { ok: false, status: 'timed_out' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface DispatchContext {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  pageReader?: PageReader;
  search?: KirRunOptions['search'];
  /** Retrieval query resolved by the runtime, not authored by a model. */
  query: string;
  /** Today's date, for freshness scoring. */
  now: () => number;
  /** Shared sinks the retrieval steps fill. */
  sources: WebSource[];
  pages: PageReadBatch['pages'];
}

type DispatchResult =
  | { ok: true; output: unknown; untrusted: boolean }
  | { ok: false; code: string; message: string; transient: boolean };

async function dispatchTool(
  step: KirPlanStep,
  context: DispatchContext,
): Promise<DispatchResult> {
  const tool = step.tool;
  if (!tool) return { ok: false, code: 'no_tool', message: 'Plan step has no tool.', transient: false };

  if (tool === 'web_search') {
    if (!context.search) return { ok: false, code: 'not_configured', message: 'Search is not configured.', transient: false };
    const outcome = await context.search(context.query);
    if (!outcome.ok) {
      // Provider failures are transient; a malformed query is not.
      return {
        ok: false,
        code: outcome.code,
        message: 'The web search did not return usable results.',
        transient: outcome.code !== 'invalid_query' && outcome.code !== 'not_configured',
      };
    }
    context.sources.push(...outcome.sources);
    return { ok: true, output: { sources: outcome.sources.length }, untrusted: true };
  }

  if (tool === 'page_read') {
    const urls = extractPageUrls(context.query);
    if (urls.length === 0) {
      return { ok: false, code: 'no_url', message: 'No readable URL was supplied.', transient: false };
    }
    const batch = await readWebPages(urls, {
      ...(context.signal ? { signal: context.signal } : {}),
      ...(context.pageReader ? { pageReader: context.pageReader } : {}),
    });
    if (batch.pages.length === 0) {
      return { ok: false, code: 'page_read_failed', message: 'The shared page could not be read.', transient: true };
    }
    context.pages.push(...batch.pages);
    context.sources.push(...batch.pages.map((page) => page.source));
    return { ok: true, output: { pages: batch.pages.length }, untrusted: true };
  }

  // Registered deterministic server tools: the registry validates the input
  // schema and returns a typed result, so no tool argument is trusted blindly.
  const execution: ToolExecutionResult = await executeServerTool(
    tool as ServerToolName,
    step.input ?? {},
    {
      ...(context.signal ? { signal: context.signal } : {}),
      ...(context.fetchImpl ? { fetchImpl: context.fetchImpl } : {}),
      allowNetwork: true,
    },
  );
  if (!execution.ok) {
    const transient = execution.error.code === 'EXECUTION_ERROR';
    return {
      ok: false,
      code: execution.error.code,
      message: execution.error.message,
      transient,
    };
  }
  // `fetch_live_intelligence` output is third-party text; the others are
  // computed server-side and may be trusted as observations.
  return {
    ok: true,
    output: execution.output,
    untrusted: tool === 'fetch_live_intelligence',
  };
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

export interface ExecutePlanInput {
  plan: KirPlan;
  run: KirRunOptions;
  /** Tool inputs already resolved deterministically by the caller. */
  stepInputs: Readonly<Record<string, Record<string, unknown>>>;
  query: string;
}

/**
 * Execute a plan, respecting dependency order, concurrency, retries and budget.
 *
 * Never throws for a tool failure: a failed step is reported as a failed step.
 * Only a programming error (a malformed plan) throws.
 */
export async function executePlan(input: ExecutePlanInput): Promise<KirExecutionOutcome> {
  const { plan, run } = input;
  const machine = new KirStateMachine();
  machine.transition('UNDERSTOOD');
  machine.transition('ROUTED');
  machine.transition('PLANNED');

  const results: KirStepResult[] = [];
  const failureReasons: string[] = [];
  const sources: WebSource[] = [];
  const pages: PageReadBatch['pages'] = [];
  const startedAt = (run.now ?? Date.now)();

  if (plan.requiresApproval) {
    // No capability in the registry mutates external state. If one ever does,
    // this is the gate: it refuses to execute rather than asking silently.
    machine.transition('APPROVAL_REQUIRED');
    machine.transition('CANCELLED');
    return {
      results,
      sources,
      pages,
      state: machine.state,
      cancelled: true,
      failureReasons: ['approval_required'],
    };
  }

  const timeoutMs = Math.min(plan.budget.totalTimeoutMs, 45_000);
  const budget = new AbortController();
  const budgetTimer = setTimeout(() => {
    budget.abort(new DOMException('KIR plan budget exceeded.', 'TimeoutError'));
  }, timeoutMs);
  (budgetTimer as { unref?: () => void }).unref?.();
  const signal = run.signal ? AbortSignal.any([run.signal, budget.signal]) : budget.signal;

  const dispatchContext: DispatchContext = {
    ...(signal ? { signal } : {}),
    ...(run.fetchImpl ? { fetchImpl: run.fetchImpl } : {}),
    ...(run.pageReader ? { pageReader: run.pageReader } : {}),
    ...(run.search ? { search: run.search } : {}),
    query: input.query,
    now: run.now ?? Date.now,
    sources,
    pages,
  };

  // An already-aborted turn does no work at all: nothing is marked executed and
  // the outcome is CANCELLED, never PARTIAL (which would imply work was done).
  if (signal.aborted) {
    machine.transition('CANCELLED');
    return {
      results,
      sources,
      pages,
      state: machine.state,
      cancelled: true,
      failureReasons: ['cancelled_before_execution'],
    };
  }

  machine.transition('EXECUTING');
  try {
    const stages: KirPlanStep[][] = [];
    // Group by dependency using the same DAG helper the engine already uses.
    const executable = plan.steps.filter((step) => Boolean(step.tool));
    const remaining = new Map(executable.map((step) => [step.id, step]));
    const done = new Set<string>();
    while (remaining.size > 0) {
      const ready = [...remaining.values()].filter((step) =>
        step.dependsOn.every((dep) => done.has(dep) || !remaining.has(dep)),
      );
      if (ready.length === 0) throw new Error('KIR plan contains a dependency cycle.');
      stages.push(ready.slice(0, plan.budget.maxConcurrency));
      for (const step of stages.at(-1)!) {
        remaining.delete(step.id);
        done.add(step.id);
      }
    }

    for (const stage of stages) {
      if (signal.aborted) break;
      const stageResults = await Promise.all(
        stage.map((step) => runStep(step, dispatchContext, input, signal)),
      );
      results.push(...stageResults);
      for (const result of stageResults) {
        if (result.status !== 'succeeded') failureReasons.push(`${result.stepId}:${result.errorCode ?? result.status}`);
      }
      // A required step that failed on a retrieval turn means no grounded
      // answer is possible: stop spending budget on work that cannot be used.
      const blocked = stage.some((step) => {
        const result = stageResults.find((entry) => entry.stepId === step.id);
        return step.required && result?.status === 'failed' && plan.strategy === 'multi_step';
      });
      if (blocked) break;
    }
  } finally {
    clearTimeout(budgetTimer);
  }

  // Cancellation is decided by the signal *or* a cancelled step result: a turn
  // aborted mid-flight must never be reported as a partial answer.
  const cancelled =
    signal.aborted || results.some((result) => result.status === 'cancelled');
  const required = plan.steps.filter((step) => step.required && step.tool);
  const requiredResults = required.map((step) => results.find((entry) => entry.stepId === step.id));
  const anyRequiredFailed = requiredResults.some(
    (result) => !result || result.status !== 'succeeded',
  );
  const elapsedExceeded = (run.now ?? Date.now)() - startedAt > timeoutMs;

  let state: KirExecutionState;
  if (cancelled) state = 'CANCELLED';
  else if (anyRequiredFailed || elapsedExceeded) state = 'PARTIAL';
  else state = 'VERIFYING';

  machine.transition(state === 'VERIFYING' ? 'VERIFYING' : state === 'CANCELLED' ? 'CANCELLED' : 'PARTIAL');
  return {
    results,
    sources,
    pages,
    state: machine.state,
    cancelled,
    failureReasons,
  };
}

/** Run one step with bounded retries. Deterministic steps are never retried. */
async function runStep(
  step: KirPlanStep,
  context: DispatchContext,
  input: ExecutePlanInput,
  signal: AbortSignal,
): Promise<KirStepResult> {
  const enriched: KirPlanStep = {
    ...step,
    input: input.stepInputs[step.id] ?? step.input,
  };
  const startedAt = context.now();
  let attempts = 0;
  let lastCode = 'unknown_error';
  let lastMessage = fixedFailureMessage(String(step.tool), 'failed');

  for (let attempt = 0; attempt <= step.maxRetries; attempt += 1) {
    if (signal.aborted) {
      return {
        stepId: step.id,
        capabilityId: step.capabilityId,
        status: 'cancelled',
        durationMs: Math.max(0, context.now() - startedAt),
        attempts,
        errorCode: CANCELLED_CODE,
        errorMessage: fixedFailureMessage(String(step.tool), 'cancelled'),
      };
    }
    attempts += 1;
    const attemptResult = await withDeadline(
      async (stepSignal) =>
        dispatchTool(enriched, { ...context, signal: stepSignal }),
      step.timeoutMs,
      signal,
    );

    if (!attemptResult.ok) {
      const status: KirStepStatus = attemptResult.status;
      if (status === 'cancelled') {
        return {
          stepId: step.id,
          capabilityId: step.capabilityId,
          status,
          durationMs: Math.max(0, context.now() - startedAt),
          attempts,
          errorCode: CANCELLED_CODE,
          errorMessage: fixedFailureMessage(String(step.tool), status),
        };
      }
      lastCode = NETWORK_TIMEOUT_CODE;
      lastMessage = fixedFailureMessage(String(step.tool), status);
      continue;
    }

    const outcome = attemptResult.value;
    if (outcome.ok) {
      // A tool that returns an unusable payload has not succeeded. Validating
      // here is what stops a malformed result from becoming evidence.
      const validated = narrowToolOutput(step.capabilityId, outcome.output);
      if (validated === null) {
        return {
          stepId: step.id,
          capabilityId: step.capabilityId,
          status: 'failed',
          durationMs: Math.max(0, context.now() - startedAt),
          attempts,
          errorCode: 'invalid_tool_output',
          errorMessage: fixedFailureMessage(String(step.tool), 'failed'),
        };
      }
      return {
        stepId: step.id,
        capabilityId: step.capabilityId,
        status: 'succeeded',
        durationMs: Math.max(0, context.now() - startedAt),
        attempts,
        output: validated,
        untrusted: outcome.untrusted,
      };
    }
    lastCode = outcome.code;
    lastMessage = outcome.message;
    if (!outcome.transient) break;
  }

  return {
    stepId: step.id,
    capabilityId: step.capabilityId,
    status: 'failed',
    durationMs: Math.max(0, context.now() - startedAt),
    attempts,
    errorCode: lastCode,
    errorMessage: lastMessage,
  };
}

/** Bind the real search runner so callers do not have to know its shape. */
export function defaultSearchRunner(run: KirRunOptions): NonNullable<KirRunOptions['search']> {
  return async (query: string) => {
    const outcome = await runWebSearch(queryFromUserContent(query), {
      ...(run.signal ? { signal: run.signal } : {}),
      ...(run.fetchImpl ? { fetchImpl: run.fetchImpl } : {}),
    });
    if (!outcome.ok) return { ok: false as const, code: outcome.code };
    return { ok: true as const, sources: outcome.sources };
  };
}
