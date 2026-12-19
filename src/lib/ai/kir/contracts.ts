/**
 * Kavora Intelligence Runtime (KIR) — typed contracts.
 *
 * KIR is the decision layer above the existing chat engine. It answers four
 * questions deterministically, before any provider token is spent:
 *
 *  1. What did the user actually ask for?            (Engine 1: understanding)
 *  2. Which verified capability should do the work?  (Engine 2: routing)
 *  3. How much machinery does the turn deserve?      (Engine 3: planning)
 *  4. What evidence backs the answer, and is it good? (Engine 4: evidence)
 *
 * Every type here is serialisable so a decision can be logged, replayed from a
 * fixture, or asserted in a benchmark without reaching a provider.
 *
 * Nothing in this module performs I/O. Anything that does lives in
 * `executor.ts`, and it only ever runs through the existing server tools.
 */
import type { Provider } from '@/lib/ai/provider-client';
import type { WebSource } from '@/types/web-search';
import type { ServerToolName } from '@/server/tools/tool-registry';

// ============================================================================
// Engine 1 — cognitive understanding
// ============================================================================

/**
 * The kind of work the request needs. Deliberately about *task shape*, not
 * topic: "explain closures" and "explain the CAP theorem" are both `reasoning`
 * while only the second one is complex.
 */
export type KirTaskCategory =
  | 'conversation'
  | 'general_knowledge'
  | 'factual_verification'
  | 'reasoning'
  | 'mathematics'
  | 'coding'
  | 'research'
  | 'current_information'
  | 'document_analysis'
  | 'image_analysis'
  | 'structured_data'
  | 'multi_step';

export type KirComplexity = 'trivial' | 'simple' | 'moderate' | 'complex';

/**
 * How the answer is expected to be shaped. The composer uses this instead of
 * guessing from lexical cues alone, so a comparison gets a table and a
 * tutorial gets ordered steps.
 */
export type KirOutputShape =
  | 'paragraphs'
  | 'short_explanation'
  | 'comparison'
  | 'steps'
  | 'sections'
  | 'code'
  | 'list'
  | 'conversation';

export type KirAmbiguity =
  /** Self-contained enough to answer. */
  | 'none'
  /** Usable, but a missing detail changes the answer materially. */
  | 'underspecified'
  /** Cannot be answered without the user choosing what they meant. */
  | 'needs_clarification';

/** What a clarification turn is missing; drives which fixed question is asked. */
export type KirClarificationReason = 'deixis' | 'comparison' | 'action';

/** Whether the answer depends on information outside the model. */
export type KirEvidenceNeed = 'none' | 'optional' | 'required';

export interface KirIntent {
  /** The trimmed latest user turn the classification ran on. */
  text: string;
  category: KirTaskCategory;
  /** Ranked categories when more than one applies; first element repeats `category`. */
  categories: readonly KirTaskCategory[];
  complexity: KirComplexity;
  output: KirOutputShape;
  ambiguity: KirAmbiguity;
  /** Short, user-safe note naming what is missing (only for underspecified turns). */
  ambiguityNote?: string;
  /** Which fixed clarification the runtime may ask, when it decides to ask one. */
  ambiguityReason?: KirClarificationReason;
  evidenceNeed: KirEvidenceNeed;
  /** The information may have changed since training — freshness matters. */
  needsFreshness: boolean;
  /** Risk of a materially harmful answer if wrong (medical/legal/financial/security). */
  risk: 'low' | 'elevated' | 'high';
  /** Lexical/structural signals that fired. Fixed vocabulary, safe to log. */
  signals: readonly string[];
  /** True when attachments on this turn must be inspected before answering. */
  requiresAttachments: boolean;
  needsVision: boolean;
  needsTools: boolean;
}

// ============================================================================
// Engine 2 — capability registry and dynamic routing
// ============================================================================

export type KirCapabilityKind = 'model' | 'tool';

/**
 * Capability identifiers are stable strings so telemetry stays comparable across
 * provider catalogue changes.
 */
export interface KirModelCapability {
  kind: 'model';
  /** Stable id, e.g. `anthropic:claude-sonnet-4-6`. */
  id: string;
  provider: Provider;
  model: string;
  /** Server env var that must be set for this lane to be available. */
  envKey: string;
  /** Task shapes this model is a reasonable primary for. */
  taskCategories: readonly KirTaskCategory[];
  supportsTools: boolean;
  supportsVision: boolean;
  supportsReasoning: boolean;
  supportsTemperature: boolean;
  supportsStructuredOutput: boolean;
  supportsStreaming: boolean;
  contextWindow: number;
  maxOutputTokens: number;
  /** Documented, provider-published decode characteristics. No invented numbers. */
  latency: { ttftMs: number; tokensPerSecond: number };
  /** Relative cost band from public pricing tiers; used only to break ties. */
  cost: 'low' | 'medium' | 'high';
  /** Ordering weight for the deep lane; higher = tried first when quality dominates. */
  qualityRank: number;
}

export interface KirToolCapability {
  kind: 'tool';
  id: string;
  /** Registered server tool name, or `web_search` / `page_read` for retrieval. */
  tool: ServerToolName | 'web_search' | 'page_read';
  description: string;
  /** Task shapes this tool materially improves. */
  taskCategories: readonly KirTaskCategory[];
  /** True when the tool needs outbound network access. */
  network: boolean;
  /** True when the result is third-party text and must be treated as untrusted. */
  untrusted: boolean;
  /** True when repeating the call with identical input is safe and cheap. */
  idempotent: boolean;
  /** Wall-clock ceiling the runtime enforces for one invocation. */
  timeoutMs: number;
  /** Per-turn invocation ceiling. */
  maxCallsPerTurn: number;
  /** Task categories where this tool must never be selected. */
  deniedFor?: readonly KirTaskCategory[];
}

export type KirCapability = KirModelCapability | KirToolCapability;

export type KirExecutionStrategy = 'direct' | 'single_tool' | 'multi_step';

export interface KirRouteDecision {
  strategy: KirExecutionStrategy;
  /** Ordered provider lanes for this turn: primary first, then fallbacks. */
  lanes: readonly KirModelCapability[];
  /** Tools selected for this turn, in dependency order. */
  tools: readonly KirToolCapability[];
  /** Whether the built-in keyless lane may be used when no key is configured. */
  allowBuiltInLane: boolean;
  /** Human-readable, credential-free rationale for logs and benchmarks. */
  rationale: string;
  /** Capabilities the turn requires; no lane missing one may be selected. */
  required: {
    vision: boolean;
    tools: boolean;
    reasoning: boolean;
    longContext: boolean;
  };
}

// ============================================================================
// Engine 3 — planning and execution state machine
// ============================================================================

export type KirExecutionState =
  | 'RECEIVED'
  | 'UNDERSTOOD'
  | 'ROUTED'
  | 'PLANNED'
  | 'APPROVAL_REQUIRED'
  | 'EXECUTING'
  | 'VERIFYING'
  | 'COMPOSING'
  | 'COMPLETED'
  | 'PARTIAL'
  | 'FAILED'
  | 'CANCELLED';

/** Legal lifecycle edges. Every transition is validated against this table. */
export const KIR_STATE_TRANSITIONS: Readonly<
  Record<KirExecutionState, readonly KirExecutionState[]>
> = {
  RECEIVED: ['UNDERSTOOD', 'FAILED', 'CANCELLED'],
  UNDERSTOOD: ['ROUTED', 'FAILED', 'CANCELLED'],
  ROUTED: ['PLANNED', 'FAILED', 'CANCELLED'],
  PLANNED: ['APPROVAL_REQUIRED', 'EXECUTING', 'COMPOSING', 'PARTIAL', 'FAILED', 'CANCELLED'],
  APPROVAL_REQUIRED: ['EXECUTING', 'CANCELLED', 'FAILED'],
  EXECUTING: ['VERIFYING', 'COMPOSING', 'PARTIAL', 'FAILED', 'CANCELLED'],
  VERIFYING: ['COMPOSING', 'PARTIAL', 'FAILED', 'CANCELLED'],
  COMPOSING: ['COMPLETED', 'PARTIAL', 'FAILED', 'CANCELLED'],
  COMPLETED: [],
  PARTIAL: [],
  FAILED: [],
  CANCELLED: [],
};

export interface KirPlanStep {
  id: string;
  /** Capability id from the registry. */
  capabilityId: string;
  /** Tool name for tool steps; undefined for the composition step. */
  tool?: ServerToolName | 'web_search' | 'page_read';
  /** Validated input for the tool. Never model-authored on this path. */
  input?: Record<string, unknown>;
  /** Step ids that must finish successfully first. */
  dependsOn: readonly string[];
  /** True when a failure here makes the whole plan's answer incomplete. */
  required: boolean;
  /** Bounded retries for transient failures. Deterministic tools use 0. */
  maxRetries: number;
  timeoutMs: number;
  description: string;
}

export interface KirPlan {
  strategy: KirExecutionStrategy;
  steps: readonly KirPlanStep[];
  /** Hard ceilings; the executor refuses work beyond them. */
  budget: {
    maxSteps: number;
    maxToolCalls: number;
    totalTimeoutMs: number;
    /** Max independent calls in flight at once. */
    maxConcurrency: number;
    /** Output ceilings used by the composer/engine. */
    maxOutputTokens: number;
    maxEvidenceChars: number;
  };
  /** True when the plan mutates external state and needs explicit approval. */
  requiresApproval: boolean;
}

export type KirStepStatus = 'succeeded' | 'failed' | 'skipped' | 'timed_out' | 'cancelled';

export interface KirStepResult {
  stepId: string;
  capabilityId: string;
  status: KirStepStatus;
  durationMs: number;
  attempts: number;
  /** Fixed, credential-free failure code. */
  errorCode?: string;
  /** Fixed, credential-free failure sentence for the user. */
  errorMessage?: string;
  /** Structured, validated tool output. Untrusted when `untrusted` is set. */
  output?: unknown;
  /** True when this output is third-party text that must not be trusted. */
  untrusted?: boolean;
}

// ============================================================================
// Engine 4 — evidence intelligence
// ============================================================================

export interface KirEvidenceSource {
  /** Stable per-turn id (`E1`, `E2`, …) used only in telemetry, never shown. */
  id: string;
  url: string;
  domain: string;
  title: string;
  /** Publication date, when the source stated one. */
  publishedAt?: string;
  /** When the runtime retrieved it. */
  retrievedAt: string;
  /** Authority tier from the existing evidence-quality scorer. */
  authority:
    | 'primary-official'
    | 'academic-dataset'
    | 'standards-body'
    | 'reputable-technical'
    | 'encyclopedic'
    | 'community'
    | 'unknown';
  /** 0..1 relevance to the query. */
  relevance: number;
  /** 0..1 freshness for this turn's freshness requirement. */
  freshness: number;
  /** True when the runtime actually read the page body, not just a snippet. */
  pageTextRead: boolean;
  /** Snippet or truncated page text. Untrusted. */
  text: string;
}

export type KirClaimSupport = 'supported' | 'weakly_supported' | 'unsupported' | 'contradicted';

export interface KirClaim {
  /** The material statement found in the draft, trimmed. */
  text: string;
  support: KirClaimSupport;
  /** Evidence ids that appear to carry the claim. */
  evidenceIds: readonly string[];
  /** Fixed-vocabulary reason, safe to log. */
  reason: string;
}

export interface KirEvidenceSet {
  query: string;
  sources: readonly KirEvidenceSource[];
  claims: readonly KirClaim[];
  /** Material disagreements between independent sources. */
  conflicts: readonly { topic: string; sourceIds: readonly string[]; note: string }[];
  /** True when at least one source was retrieved live this turn. */
  live: boolean;
  /** True when a required-evidence turn ended with nothing usable. */
  empty: boolean;
  /** 0..1 aggregate grounding score over the material claims. */
  groundingScore: number;
}

// ============================================================================
// Engine 6 — observability
// ============================================================================

export interface KirTelemetry {
  requestId: string;
  /** Coarse, non-identifying client class only — never a key or user id. */
  surface: string;
  startedAt: string;
  intent: {
    category: KirTaskCategory;
    complexity: KirComplexity;
    ambiguity: KirAmbiguity;
    evidenceNeed: KirEvidenceNeed;
    signals: readonly string[];
  };
  route: {
    strategy: KirExecutionStrategy;
    model: string | null;
    provider: string | null;
    lanes: readonly string[];
    tools: readonly string[];
    fallbacks: number;
    rationale: string;
  };
  plan: {
    steps: number;
    requiredSteps: number;
    toolCalls: number;
    maxSteps: number;
  };
  execution: {
    attempted: number;
    succeeded: number;
    failed: number;
    timedOut: number;
    retries: number;
    totalLatencyMs: number;
  };
  evidence: {
    sources: number;
    liveSources: number;
    claimsChecked: number;
    unsupported: number;
    contradicted: number;
  };
  completion: { state: KirExecutionState; failureReason?: string };
}

// ============================================================================
// Runtime facade
// ============================================================================

export interface KirProviderContext {
  provider: Provider;
  upstreamModel?: string;
  /** Presence only; credential material never enters the decision layer. */
  byok: boolean;
}

export interface KirTurnInput {
  messages: readonly { role: 'system' | 'user' | 'assistant'; content: string }[];
  modelId: string;
  /** Server-derived exact picker selection; legacy profiles remain automatic. */
  pinSelectedModel?: boolean;
  /** Credential-free provider identity used to validate exact/BYOK lanes. */
  providerConfig?: KirProviderContext;
  extendedThinking: boolean;
  webSearch: boolean;
  hasAttachments: boolean;
  hasImages: boolean;
  hasPdf: boolean;
  /** A dedicated connected-app turn: never reroute into a search turn. */
  hasConnectedAppTurn: boolean;
  /** Resolved latest user turn. */
  latestUserText: string;
  /** Environment variable lookup; injected so tests can control availability. */
  env: (key: string) => string | undefined;
  /** False when the deployment forbids server-side provider keys. */
  allowServerProviders: boolean;
  /** True when a Tavily key is configured, so a search turn can actually run. */
  searchConfigured: boolean;
}

/**
 * Everything one turn needs, decided before the first provider call. The engine
 * consumes this; the route may consume it to decide whether to promote a turn
 * into a grounded search turn.
 */
export interface KirDecision {
  intent: KirIntent;
  route: KirRouteDecision;
  plan: KirPlan;
  telemetry: KirTelemetry;
  /** True when the runtime, not the user, selected retrieval for this turn. */
  autoRetrieval: boolean;
  /** Query the runtime would use for retrieval. */
  retrievalQuery?: string;
}

/**
 * Fixed status vocabulary for the streamed execution progress.
 *
 * These are the exact strings the UI may show while KIR works. They are an
 * allowlist rather than free text so the route never forwards model-authored or
 * user-authored status text to the client.
 */
export const KIR_PROGRESS_STAGES = [
  'understanding',
  'searching',
  'reading',
  'comparing',
  'verifying',
  'composing',
] as const;

export type KirProgressStage = (typeof KIR_PROGRESS_STAGES)[number];

export const KIR_PROGRESS_TEXT: Readonly<Record<KirProgressStage, string>> = Object.freeze({
  understanding: 'Understanding your request',
  searching: 'Searching authoritative sources',
  reading: 'Reading the sources',
  comparing: 'Comparing evidence',
  verifying: 'Verifying important claims',
  composing: 'Preparing your answer',
});

/**
 * Fixed clarifications the runtime may ask instead of guessing.
 *
 * One sentence per reason: a pronoun with no referent, a comparison with no
 * criterion, and an action verb with no target are different problems, and the
 * same generic question reads as a non-answer to all three.
 */
export const KIR_CLARIFICATIONS: Readonly<Record<KirClarificationReason, string>> = Object.freeze({
  deixis:
    "Which one do you mean? Share the name or a line of context and I'll continue from there.",
  comparison: 'Which criteria should decide it - speed, cost, quality, or something else?',
  action: 'What would you like help with? A short description or the text itself is enough.',
});

/** Narrow an unknown stage name to the fixed vocabulary. */
export function isKirProgressStage(value: unknown): value is KirProgressStage {
  return typeof value === 'string' && (KIR_PROGRESS_STAGES as readonly string[]).includes(value);
}

export interface KirRunOptions {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Injected page reader, matching the engine's testing seam. */
  pageReader?: import('@/server/search/page-reader').PageReader;
  /** Injected search runner; defaults to the real Tavily-backed search. */
  search?: (
    query: string,
  ) => Promise<{ ok: true; sources: WebSource[] } | { ok: false; code: string }>;
}

export interface KirExecutionOutcome {
  results: readonly KirStepResult[];
  /** Retrieval sources actually gathered, if any. */
  sources: readonly WebSource[];
  /** Pages whose body text was read; each keeps its source metadata and body. */
  pages: readonly import('@/server/search/page-reader').ReadPage[];
  state: KirExecutionState;
  cancelled: boolean;
  /** Per-step trace summary for telemetry: never contents. */
  failureReasons: readonly string[];
}
