/**
 * ENGINE 6 — Runtime observability.
 *
 * Privacy rules, enforced structurally rather than by review:
 *
 *  - `KirTelemetry` (see `contracts.ts`) has no field that can hold message
 *    content, a query string, a URL, a document, a token, an API key or a user
 *    id. Only fixed vocabulary, ids from the registry, counts and durations.
 *  - `sanitizeTelemetry` narrows every string through an allowlist of ids and a
 *    length cap before it can reach a log line, so a future field added by
 *    mistake is still not printable.
 *  - Logging is one structured line per turn, at the same level and in the same
 *    prefix format the route already uses (`[chat] ...`), so existing log
 *    tooling keeps working.
 *
 * The in-process counters exist so the benchmark suite and `/api/health`-style
 * diagnostics can report real numbers instead of impressions.
 */
import type { KirExecutionOutcome, KirTelemetry } from './contracts';
import { isProvider } from '@/lib/ai/provider-client';
import {
  findModelCapability,
  findToolCapability,
  modelCapabilityById,
  TOOL_CAPABILITIES,
} from './registry';

/** Characters allowed in any logged identifier: registry ids are `a:b_c-1`. */
const SAFE_ID = /^[a-zA-Z0-9_.:-]{1,96}$/;

function safeId(value: string | null | undefined): string | null {
  if (!value) return null;
  return SAFE_ID.test(value) ? value.toLowerCase() : null;
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

/** Slashes are valid in upstream IDs, but only registered IDs may cross the log boundary. */
function safeLaneId(value: string | null | undefined): string | null {
  if (!value || value.length > 160 || hasControlCharacters(value)) return null;
  return modelCapabilityById(value) ? value : null;
}

function safeModelId(
  value: string | null | undefined,
  provider: string | null | undefined,
): string | null {
  if (!value || !provider || !isProvider(provider)) return null;
  return findModelCapability(provider, value) ? value : null;
}

function safeToolId(value: string | null | undefined): string | null {
  if (!value || value.length > 160 || hasControlCharacters(value)) return null;
  return findToolCapability(value) || TOOL_CAPABILITIES.some((tool) => tool.tool === value)
    ? value
    : null;
}

/**
 * Reduce a telemetry record to what is safe to print.
 *
 * Every string field is either a registered identifier, a fixed enum value, or
 * dropped. Numbers are clamped to finite values.
 */
export function sanitizeTelemetry(telemetry: KirTelemetry): Record<string, unknown> {
  const count = (value: number): number =>
    Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;

  return {
    requestId: safeId(telemetry.requestId),
    surface: safeId(telemetry.surface),
    intent: {
      category: telemetry.intent.category,
      complexity: telemetry.intent.complexity,
      ambiguity: telemetry.intent.ambiguity,
      evidenceNeed: telemetry.intent.evidenceNeed,
      signals: telemetry.intent.signals.slice(0, 12).map((signal) => safeId(signal)).filter(Boolean),
    },
    route: {
      strategy: telemetry.route.strategy,
      model: safeModelId(telemetry.route.model, telemetry.route.provider),
      provider: isProvider(telemetry.route.provider) ? telemetry.route.provider : null,
      lanes: telemetry.route.lanes.slice(0, 6).map((lane) => safeLaneId(lane)).filter(Boolean),
      tools: telemetry.route.tools.slice(0, 6).map((tool) => safeToolId(tool)).filter(Boolean),
      fallbacks: count(telemetry.route.fallbacks),
      // The rationale is built from registry ids and fixed enum values joined by
      // `=`/`|`/space; keep only the safe tokens so nothing free-form can leak.
      rationale:
        telemetry.route.rationale
          .split(/[^a-zA-Z0-9_.:-]+/)
          .map((token) => safeId(token))
          .filter(Boolean)
          .slice(0, 10)
          .join('_') || null,
    },
    plan: {
      steps: count(telemetry.plan.steps),
      requiredSteps: count(telemetry.plan.requiredSteps),
      toolCalls: count(telemetry.plan.toolCalls),
      maxSteps: count(telemetry.plan.maxSteps),
    },
    execution: {
      attempted: count(telemetry.execution.attempted),
      succeeded: count(telemetry.execution.succeeded),
      failed: count(telemetry.execution.failed),
      timedOut: count(telemetry.execution.timedOut),
      retries: count(telemetry.execution.retries),
      totalLatencyMs: count(telemetry.execution.totalLatencyMs),
    },
    evidence: {
      sources: count(telemetry.evidence.sources),
      liveSources: count(telemetry.evidence.liveSources),
      claimsChecked: count(telemetry.evidence.claimsChecked),
      unsupported: count(telemetry.evidence.unsupported),
      contradicted: count(telemetry.evidence.contradicted),
    },
    completion: {
      state: telemetry.completion.state,
      failureReason: safeId(telemetry.completion.failureReason),
    },
  };
}

/**
 * Emit exactly one structured line for the turn.
 *
 * `console.info` matches the route's existing `[chat]` diagnostics. `now` is
 * injectable so tests can assert the line without touching the clock.
 */
export function logKirTurn(telemetry: KirTelemetry, sink: (line: string) => void = console.info): void {
  sink(`[kir] turn ${JSON.stringify(sanitizeTelemetry(telemetry))}`);
}

// ---------------------------------------------------------------------------
// In-process counters
// ---------------------------------------------------------------------------

export interface KirMetricsSnapshot {
  turns: number;
  direct: number;
  singleTool: number;
  multiStep: number;
  autoRetrievalTurns: number;
  turnsWithEvidence: number;
  turnsWithPartialResults: number;
  cancelled: number;
  failed: number;
  clarificationAsks: number;
  totalToolCalls: number;
  failedToolCalls: number;
  retries: number;
  unsupportedClaimsDetected: number;
  contradictedClaimsDetected: number;
  totalExecutionLatencyMs: number;
  /** Turns that never left the direct path — the fast-path share of traffic. */
  fastPathTurns: number;
}

const EMPTY_SNAPSHOT: KirMetricsSnapshot = {
  turns: 0,
  direct: 0,
  singleTool: 0,
  multiStep: 0,
  autoRetrievalTurns: 0,
  turnsWithEvidence: 0,
  turnsWithPartialResults: 0,
  cancelled: 0,
  failed: 0,
  clarificationAsks: 0,
  totalToolCalls: 0,
  failedToolCalls: 0,
  retries: 0,
  unsupportedClaimsDetected: 0,
  contradictedClaimsDetected: 0,
  totalExecutionLatencyMs: 0,
  fastPathTurns: 0,
};

let metrics: KirMetricsSnapshot = { ...EMPTY_SNAPSHOT };

/** Record one finished turn. Counts only; no identifiers are retained. */
export function recordKirTurn(input: {
  telemetry: KirTelemetry;
  outcome?: Pick<KirExecutionOutcome, 'results' | 'state' | 'cancelled'>;
  autoRetrieval: boolean;
}): void {
  const { telemetry, outcome } = input;
  metrics.turns += 1;
  if (telemetry.route.strategy === 'direct') metrics.direct += 1;
  if (telemetry.route.strategy === 'single_tool') metrics.singleTool += 1;
  if (telemetry.route.strategy === 'multi_step') metrics.multiStep += 1;
  if (telemetry.route.strategy === 'direct' && telemetry.plan.toolCalls === 0) {
    metrics.fastPathTurns += 1;
  }
  if (input.autoRetrieval) metrics.autoRetrievalTurns += 1;
  if (telemetry.evidence.sources > 0) metrics.turnsWithEvidence += 1;
  if (telemetry.intent.ambiguity === 'needs_clarification') metrics.clarificationAsks += 1;
  if (telemetry.completion.state === 'PARTIAL') metrics.turnsWithPartialResults += 1;
  if (telemetry.completion.state === 'CANCELLED' || outcome?.cancelled) metrics.cancelled += 1;
  if (telemetry.completion.state === 'FAILED') metrics.failed += 1;
  metrics.totalToolCalls += outcome?.results.length ?? 0;
  metrics.failedToolCalls += (outcome?.results ?? []).filter((result) => result.status !== 'succeeded').length;
  metrics.retries += (outcome?.results ?? []).reduce(
    (total, result) => total + Math.max(0, result.attempts - 1),
    0,
  );
  metrics.unsupportedClaimsDetected += telemetry.evidence.unsupported;
  metrics.contradictedClaimsDetected += telemetry.evidence.contradicted;
  metrics.totalExecutionLatencyMs += telemetry.execution.totalLatencyMs;
}

export function getKirMetricsSnapshot(): KirMetricsSnapshot {
  return { ...metrics };
}

export function resetKirMetrics(): void {
  metrics = { ...EMPTY_SNAPSHOT };
}
