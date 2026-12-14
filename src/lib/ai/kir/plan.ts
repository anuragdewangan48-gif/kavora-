/**
 * ENGINE 3 — Adaptive Planning.
 *
 * Turns a route into a bounded, dependency-aware plan. Two invariants:
 *
 *  1. A plan is finite. Steps, tool calls, wall-clock time, concurrency and
 *     evidence size all have hard ceilings. There is no "keep going until done".
 *  2. A plan never contains an operation that mutates external state on its
 *     own. Every capability KIR may execute is read-only; anything else is
 *     flagged `requiresApproval` and is never executed by the runtime.
 *
 * Simple turns plan to a single composition step, which costs nothing. A
 * greeting, a definition or a rewrite therefore stays exactly as fast as it was
 * before KIR existed.
 */
import { computeDagStages } from '@/server/orchestrator/dag-runner';
import type {
  KirIntent,
  KirPlan,
  KirPlanStep,
  KirRouteDecision,
  KirToolCapability,
} from './contracts';

/** Absolute ceilings for one turn. */
export const KIR_BUDGET = Object.freeze({
  maxSteps: 6,
  maxToolCalls: 4,
  totalTimeoutMs: 45_000,
  maxConcurrency: 3,
  maxOutputTokens: 8_192,
  maxEvidenceChars: 12_000,
});

/** Per-tool wall-clock ceilings are the tool's own, further capped by the budget. */
const TOOL_TIMEOUT_CAP_MS = 15_000;

/**
 * Whether a capability is safe to run without asking the user.
 *
 * Read-only tool invocations on the server are auto-approved because the user
 * asked a question and the tool answers it. Nothing in the registry writes,
 * sends, deletes or purchases, so this predicate is currently a structural
 * assertion; it exists so that adding a mutating tool cannot silently bypass
 * approval.
 */
export function isAutoApproved(capability: KirToolCapability): boolean {
  // The registry is typed to read-only server tools and retrieval. Anything
  // that is not one of those is refused here, not later.
  return (
    capability.tool === 'calculate_and_verify' ||
    capability.tool === 'analyze_code_structure' ||
    capability.tool === 'query_knowledge_index' ||
    capability.tool === 'fetch_live_intelligence' ||
    capability.tool === 'web_search' ||
    capability.tool === 'page_read'
  );
}

let stepCounter = 0;
function nextStepId(prefix: string): string {
  stepCounter += 1;
  return `${prefix}_${String(stepCounter).padStart(3, '0')}`;
}

/** Reset the deterministic step-id sequence. Tests only. */
export function resetPlanCounter(): void {
  stepCounter = 0;
}

export interface BuildPlanInput {
  intent: KirIntent;
  route: KirRouteDecision;
  /** Tools the runtime may actually attempt, already filtered by configuration. */
  tools: readonly KirToolCapability[];
}

/**
 * Build the execution plan.
 *
 * Dependency shape:
 *   math/code tools      → parallel, independent
 *   web_search           → first retrieval step
 *   page_read            → depends on nothing (user-supplied URL)
 *   live_intelligence    → depends on web_search (it is the labelled fallback)
 *   compose              → depends on every required step
 */
export function buildPlan(input: BuildPlanInput): KirPlan {
  const { intent, route, tools } = input;
  const requiresApproval = tools.some((tool) => !isAutoApproved(tool));
  const steps: KirPlanStep[] = [];

  // A clarification turn does no work: the single step is the question.
  if (intent.ambiguity === 'needs_clarification' || route.strategy === 'direct') {
    steps.push({
      id: nextStepId('compose'),
      capabilityId: 'composer:answer',
      dependsOn: [],
      required: true,
      maxRetries: 0,
      timeoutMs: 0,
      description: 'Compose the answer without additional tool work.',
    });
    return {
      strategy: route.strategy === 'single_tool' ? 'direct' : route.strategy,
      steps,
      budget: { ...KIR_BUDGET, maxSteps: 1, maxToolCalls: 0 },
      requiresApproval,
    };
  }

  const toolSteps = new Map<string, KirPlanStep>();
  for (const tool of tools.slice(0, KIR_BUDGET.maxToolCalls)) {
    const id = nextStepId('step');
    const dependsOn: string[] =
      tool.tool === 'fetch_live_intelligence'
        ? [...toolSteps.values()]
            .filter((step) => step.tool === 'web_search')
            .map((step) => step.id)
        : [];
    const step: KirPlanStep = {
      id,
      capabilityId: tool.id,
      tool: tool.tool,
      dependsOn,
      // Retrieval is required for an evidence-required turn: a failed search
      // must degrade the answer honestly rather than disappear silently.
      required: intent.evidenceNeed === 'required' || tool.tool === 'calculate_and_verify',
      // Deterministic tools are never retried: a second identical call returns
      // the same answer at the same cost. Network tools get one retry.
      maxRetries: tool.network ? 1 : 0,
      timeoutMs: Math.min(tool.timeoutMs, TOOL_TIMEOUT_CAP_MS),
      description: tool.description,
    };
    toolSteps.set(tool.id, step);
    steps.push(step);
  }

  steps.push({
    id: nextStepId('compose'),
    capabilityId: 'composer:answer',
    dependsOn: steps.filter((step) => step.required).map((step) => step.id),
    required: true,
    maxRetries: 0,
    timeoutMs: 0,
    description: 'Compose, verify and stream the answer.',
  });

  const toolCallBudget = Math.min(
    KIR_BUDGET.maxToolCalls,
    tools.reduce((total, tool) => total + tool.maxCallsPerTurn, 0),
  );
  const totalTimeoutMs = Math.min(
    KIR_BUDGET.totalTimeoutMs,
    steps.reduce((total, step) => total + step.timeoutMs * (step.maxRetries + 1), 0) + 1_000,
  );

  return {
    strategy: steps.length > 2 ? 'multi_step' : steps.length === 2 ? 'single_tool' : 'direct',
    steps,
    budget: {
      ...KIR_BUDGET,
      maxSteps: Math.min(KIR_BUDGET.maxSteps, steps.length),
      maxToolCalls: toolCallBudget,
      totalTimeoutMs,
    },
    requiresApproval,
  };
}

export interface PlanStage {
  /** Steps that may run concurrently, in dependency order. */
  steps: readonly KirPlanStep[];
}

/**
 * Group plan steps into concurrency stages. Throws when a dependency cycle
 * exists, so a malformed plan fails at build time instead of deadlocking at
 * runtime.
 */
export function planStages(plan: KirPlan): PlanStage[] {
  const executable = plan.steps.filter((step) => step.timeoutMs > 0 || step.dependsOn.length > 0);
  if (executable.length === 0) return [];
  const nodes = executable.map((step) => ({ id: step.id, dependsOn: [...step.dependsOn] }));
  let grouping: string[][];
  try {
    grouping = computeDagStages(nodes);
  } catch {
    throw new Error('KIR plan contains a dependency cycle.');
  }
  const byId = new Map(executable.map((step) => [step.id, step]));
  return grouping.map((group) => ({
    steps: group
      .map((id) => byId.get(id))
      .filter((step): step is KirPlanStep => Boolean(step)),
  }));
}

/** Steps that are pure preparation and carry no timeout. */
export function toolSteps(plan: KirPlan): KirPlanStep[] {
  return plan.steps.filter((step) => Boolean(step.tool));
}
