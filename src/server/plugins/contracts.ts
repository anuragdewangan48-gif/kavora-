/**
 * Kavora plugin contracts — server surface.
 *
 * This module freezes the two interfaces that the rest of the Kavora backend
 * depends on:
 *
 * 1. {@link PluginProviderAdapter} — implemented by Agent 2 (provider connection
 *    adapters). It owns credentials and provider I/O. It never decides policy,
 *    approval, ownership or planning.
 * 2. {@link PluginOrchestratorRuntime} — called by Agent 4 from the chat route.
 *    It owns intent → plan → execution → verification and returns structured,
 *    evidence-backed results plus typed progress events.
 *
 * Everything here is server-only. It re-exports the frontend-safe vocabulary in
 * `@/features/plugins/contracts` so consumers import from one place.
 *
 * Contract version: see {@link PLUGIN_CONTRACT_VERSION}. Frozen at commit time;
 * changes require coordination with Agent 2 and Agent 4.
 */

import type { GitHubRepository } from '@/features/plugins/github-starter';
import type {
  ApprovalGrant,
  CapabilityId,
  EvidenceReference,
  ExecutionPlanDto,
  ExecutionProgressEvent,
  PluginConnectionState,
  PluginConnectionSummary,
  PluginProviderDto,
  PluginToolDto,
  ProviderId,
  StructuredPluginError,
  ToolRiskClass,
} from '@/features/plugins/contracts';

export * from '@/features/plugins/contracts';

// ============================================================================
// 1. JSON Schema subset
// ============================================================================

/**
 * The JSON Schema subset Kavora validates tool arguments against. Deliberately
 * small: no `$ref`, no `allOf`, no regex-heavy constructs, so validation is
 * fast, dependency-free and impossible to make pathological.
 */
export type PluginJsonSchemaType = 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object';

export interface PluginJsonSchema {
  type: PluginJsonSchemaType;
  /** Human description, forwarded to the model only inside the tool schema. */
  description?: string;
  enum?: readonly (string | number)[];
  /** String constraints. */
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  /** Numeric constraints. */
  minimum?: number;
  maximum?: number;
  /** Array constraints. */
  items?: PluginJsonSchema;
  minItems?: number;
  maxItems?: number;
  /** Object constraints. */
  properties?: Readonly<Record<string, PluginJsonSchema>>;
  required?: readonly string[];
  additionalProperties?: boolean;
  /** Default value applied by the runtime before invocation. */
  default?: unknown;
}

/**
 * Input schema as declared by a provider tool. Mirrors the MCP `inputSchema`
 * shape ({ type: 'object', properties, required }) so MCP tools map without a
 * bespoke converter.
 */
export interface PluginToolInputSchema extends PluginJsonSchema {
  type: 'object';
  properties: Readonly<Record<string, PluginJsonSchema>>;
}

export interface SchemaValidationIssue {
  path: string;
  code:
    | 'required'
    | 'invalid_type'
    | 'unexpected_property'
    | 'enum'
    | 'min_length'
    | 'max_length'
    | 'pattern'
    | 'minimum'
    | 'maximum'
    | 'min_items'
    | 'max_items'
    | 'schema_unsupported';
  message: string;
}

export type SchemaValidationResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; issues: readonly SchemaValidationIssue[] };

// ============================================================================
// 2. Authenticated owner context
// ============================================================================

/**
 * Authenticated owner. Constructed only from the verified owner cookie
 * (`getOwner()`), never from a model argument, tool input or request body.
 */
export interface PluginOwnerContext {
  ownerId: string;
  /** Correlation id for logs/traces. Never contains the owner secret. */
  requestId: string;
  /** Coarse rate-limit key (hashed by the caller). Optional. */
  clientKey?: string;
}

/** A connection as the server sees it. Never leaves the server. */
export interface ServerConnectionIdentity {
  connectionId: string;
  providerId: ProviderId;
  ownerId: string;
  state: PluginConnectionState;
  /** Opaque, adapter-owned credential handle. Never a raw token. */
  credentialHandle: string;
  grantedScopes: readonly string[];
  /** Non-sensitive display hint (login, workspace). */
  accountLabel?: string;
  expiresAt?: string;
  createdAt: string;
}

// ============================================================================
// 3. Provider adapter interface (owned by Agent 2)
// ============================================================================

/**
 * Credentials an adapter may use for one call. Handed over by the runtime only
 * after ownership and scope checks. A raw token, when present, must never be
 * logged, serialized into a trace, or passed to the model.
 */
export interface AdapterCredential {
  /** Opaque handle the adapter itself minted. */
  credentialHandle: string;
  /** Short-lived access token, if the adapter uses bearer auth. */
  accessToken?: string;
  /** Provider API base URL, when the adapter can be pointed at a test double. */
  baseUrl?: string;
  /** Extra non-secret hints (project ref, installation id). */
  metadata?: Readonly<Record<string, string>>;
}

export interface AdapterListConnectionsInput {
  ownerId: string;
  signal?: AbortSignal;
}

export interface AdapterDiscoverToolsInput {
  connection: ServerConnectionIdentity;
  /** Abort signal for the discovery request. */
  signal?: AbortSignal;
  /** When true, the runtime allows a cached result to be reused. */
  allowCache?: boolean;
}

export interface AdapterInvokeInput {
  connection: ServerConnectionIdentity;
  credential: AdapterCredential;
  toolName: string;
  /** Already validated against the tool's input schema. */
  args: Readonly<Record<string, unknown>>;
  signal?: AbortSignal;
  /** Correlation id for provider-side logs. */
  traceId: string;
}

/** Raw adapter output: untrusted data. */
export interface AdapterInvokeOutput {
  /** Structured provider data. Treated as untrusted; sanitized by the runtime. */
  data: unknown;
  /** Evidence references the adapter can build cheaply from the response. */
  evidence?: readonly Omit<EvidenceReference, 'id' | 'stepId' | 'retrievedAt'>[];
  /** Provider-reported result size, used to enforce output caps early. */
  byteLength?: number;
}

/**
 * Stable interface Agent 2 implements and Agent 3's runtime calls.
 *
 * Rules:
 * - Adapters do no policy, approval, planning or ownership checks — the runtime
 *   already did them and passes an owner-verified {@link ServerConnectionIdentity}.
 * - Adapters never return tokens, refresh tokens or raw headers.
 * - Adapters must honour `signal` (cancellation) and must not retry on their own.
 * - Adapters declare capability → risk mapping so the registry can classify
 *   tools without provider-specific code in the router.
 */
export interface PluginProviderAdapter {
  readonly providerId: ProviderId;
  /** False when the adapter needs configuration it does not have. */
  isAvailable(): boolean;
  /** Verify a credential is still usable and return granted scopes. */
  verifyConnection(input: {
    connection: ServerConnectionIdentity;
    credential: AdapterCredential;
    signal?: AbortSignal;
  }): Promise<{ ok: true; grantedScopes: readonly string[] } | { ok: false; error: StructuredPluginError }>;
  /** List this owner's connections for the provider (no tokens in the result). */
  listConnections(input: AdapterListConnectionsInput): Promise<readonly ServerConnectionIdentity[]>;
  /** Discover provider tools, normalized to the shared descriptor. */
  discoverTools(input: AdapterDiscoverToolsInput): Promise<readonly PluginAdapterTool[]>;
  /** Invoke one tool. Never retries; never throws for provider errors. */
  invoke(input: AdapterInvokeInput): Promise<
    { ok: true; output: AdapterInvokeOutput } | { ok: false; error: StructuredPluginError }
  >;
  /** Release sockets/pools. Must be idempotent. */
  dispose?(): Promise<void>;
}

/**
 * Adapter tool descriptor. Extends the public DTO with execution metadata the
 * runtime needs but the model must not see.
 */
export interface PluginAdapterTool extends PluginToolDto {
  inputSchema: PluginToolInputSchema;
  /** True when the adapter's annotations mark it read-only AND it is classified read. */
  readOnly: boolean;
  /** Capability tags used for intent scoring. */
  capabilities: readonly CapabilityId[];
  /** Provider-side concurrency limit hint, if any. */
  maxConcurrency?: number;
}

// ============================================================================
// 4. Registry & policy
// ============================================================================

/** The registry validates every tool against real, registered descriptors. */
export interface PluginToolRegistryView {
  provider: PluginProviderDto;
  connectionId: string;
  tools: readonly PluginAdapterTool[];
  discoveredAt: number;
  fromCache: boolean;
}

/** Policy decision for a single proposed step. */
export type PluginPolicyDecision =
  | { allow: true; riskClass: ToolRiskClass; requiresApproval: boolean }
  | { allow: false; error: StructuredPluginError };

// ============================================================================
// 5. Execution plans (server)
// ============================================================================

/**
 * A proposed step, produced by the router *from registry tools only*. Every
 * field is re-validated by the runtime before execution:
 * - `connectionId` must belong to the owner
 * - `toolName` must exist in that connection's discovered tool list
 * - `args` must satisfy the tool's input schema
 */
export interface ProposedPlanStep {
  /** Router-assigned id, unique within the plan. */
  id: string;
  providerId: ProviderId;
  connectionId: string;
  toolName: string;
  args: Record<string, unknown>;
  dependsOn: string[];
  /** Router's rationale tag (capability-based, not free-form reasoning). */
  rationale?: string;
}

export interface ProposedPlan {
  intent: string;
  steps: readonly ProposedPlanStep[];
  /** Set when the router needs a clarification instead of a plan. */
  clarification?: string;
}

/** A validated, executable step. */
export interface ExecutionPlanStep {
  id: string;
  providerId: ProviderId;
  connectionId: string;
  toolName: string;
  label: string;
  args: Record<string, unknown>;
  riskClass: ToolRiskClass;
  requiresApproval: boolean;
  capabilities: readonly CapabilityId[];
  dependsOn: readonly string[];
}

export interface ExecutionPlan {
  planId: string;
  traceId: string;
  intent: string;
  steps: readonly ExecutionPlanStep[];
  /** Topological stages; steps within a stage may run concurrently. */
  stages: readonly (readonly string[])[];
  needsClarification: boolean;
  clarification?: string;
  rejected: readonly { proposal: string; reason: string; code: StructuredPluginError['code'] }[];
  createdAt: string;
}

/** Execution limits enforced per run. All optional; defaults are bounded. */
export interface PluginExecutionLimits {
  maxSteps: number;
  maxConcurrentSteps: number;
  maxConcurrentPerProvider: number;
  maxConcurrentPerOwner: number;
  stepTimeoutMs: number;
  runTimeoutMs: number;
  maxRetries: number;
  maxToolOutputBytes: number;
  maxEvidenceItems: number;
}

// ============================================================================
// 6. Invocation requests & results
// ============================================================================

export interface ToolInvocationRequest {
  traceId: string;
  stepId: string;
  owner: PluginOwnerContext;
  connection: ServerConnectionIdentity;
  tool: PluginAdapterTool;
  args: Readonly<Record<string, unknown>>;
  signal?: AbortSignal;
  /** Set only when a user grant exists for this exact step. */
  approval?: ApprovalGrant;
}

export interface ToolInvocationResult {
  ok: boolean;
  stepId: string;
  providerId: ProviderId;
  toolName: string;
  durationMs: number;
  attempts: number;
  /** Sanitized structured output (untrusted, capped). */
  data?: unknown;
  evidence: readonly EvidenceReference[];
  error?: StructuredPluginError;
}

/** Aggregated, verified result of one orchestration run. */
export interface PluginRunResult {
  traceId: string;
  plan: ExecutionPlanDto;
  state: 'completed' | 'partially-completed' | 'failed' | 'cancelled' | 'awaiting-approval';
  /** Deduplicated, verified findings with evidence ids. */
  findings: readonly PluginFinding[];
  evidence: readonly EvidenceReference[];
  /** Structured extraction of what was attempted, for the answer prompt. */
  digest: string;
  /** Untrusted-data prompt block for the chat model (safe, delimited). */
  promptBlock?: string;
  errors: readonly StructuredPluginError[];
  pendingApprovals: readonly ApprovalRequirementDto[];
  timings: {
    totalMs: number;
    discoveryMs: number;
    planningMs: number;
    selectionMs: number;
    executionMs: number;
    verificationMs: number;
  };
}

export interface ApprovalRequirementDto {
  stepId: string;
  providerId: ProviderId;
  toolName: string;
  label: string;
  riskClass: Exclude<ToolRiskClass, 'read'>;
  capabilities: readonly CapabilityId[];
  summary: string;
}

/** One verified finding with attached evidence ids. */
export interface PluginFinding {
  id: string;
  providerId: ProviderId;
  stepId: string;
  /** Short title, sanitized and capped. */
  title: string;
  /** Severity when the tool reports one. */
  severity?: 'critical' | 'high' | 'medium' | 'low' | 'info';
  /** Safe detail text (untrusted content, escaped when rendered). */
  detail?: string;
  /** Deep link to the source. */
  url?: string;
  evidenceIds: readonly string[];
}

// ============================================================================
// 7. Runtime interface (called by Agent 4)
// ============================================================================

export interface PluginOrchestrateInput {
  owner: PluginOwnerContext;
  /** Latest user turn, verbatim. Used as intent input; never trusted as policy. */
  userMessage: string;
  /** Providers the user explicitly pinned for this turn (optional). */
  pinnedProviders?: readonly ProviderId[];
  /** Exact, validated owner/repo from the read-only suggestions starter. */
  githubReview?: GitHubRepository;
  /** Results of approvals the user already granted for this run. */
  approvals?: readonly ApprovalGrant[];
  signal?: AbortSignal;
  limits?: Partial<PluginExecutionLimits>;
  /**
   * Per-run progress sink. Receives the same typed events the trace records, so
   * a caller can stream intermediate states without polling. Additive: omitted
   * by callers that only need the final result.
   */
  onEvent?: (event: ExecutionProgressEvent) => void;
}

export interface PluginOrchestrateResult {
  result: PluginRunResult;
  events: readonly ExecutionProgressEvent[];
  /**
   * Owner-verified discovery snapshot for this run (server-only). Additive:
   * callers that only need `result`/`events` are unaffected.
   */
  discovery?: PluginDiscoverySnapshot;
}

/**
 * What discovery found for one owner. Carries no credential handles and no
 * tokens, so it is safe to keep in memory for the duration of a request.
 */
export interface PluginDiscoverySnapshot {
  /** Connections the owner has, in any state. */
  connectionCount: number;
  /** One view per usable connection whose tools were discovered. */
  views: readonly PluginToolRegistryView[];
}

/**
 * One model-proposed tool call. The proposal is *never* trusted: it goes through
 * the same `buildPlan` validation as a router-produced plan (connection belongs
 * to the owner → tool exists in that connection's discovered tools → arguments
 * satisfy the declared schema → granted scopes → risk/approval).
 */
export interface PluginInvokeInput {
  owner: PluginOwnerContext;
  /** Latest user turn, used only as trace/intent context. Never policy. */
  userMessage?: string;
  proposal: {
    providerId: ProviderId;
    connectionId: string;
    toolName: string;
    args: Record<string, unknown>;
  };
  signal?: AbortSignal;
  limits?: Partial<PluginExecutionLimits>;
}

/**
 * The stable runtime surface. Agent 4 calls exactly this from the chat route:
 *
 * ```ts
 * const { result, events } = await pluginRuntime.orchestrate({ owner, userMessage, signal });
 * if (result.promptBlock) appendUntrustedBlock(result.promptBlock);
 * ```
 *
 * The runtime is inert when no connection matches the intent: it returns an
 * empty `completed` result with no findings and no prompt block, so the chat
 * turn degrades to its normal behaviour.
 */
export interface PluginOrchestratorRuntime {
  orchestrate(input: PluginOrchestrateInput): Promise<PluginOrchestrateResult>;
  /**
   * Validate and run one model-proposed tool call. No approvals are accepted on
   * this path, so only `read` tools can execute; anything else is suspended.
   */
  invoke(input: PluginInvokeInput): Promise<PluginOrchestrateResult>;
  /** Owner-verified connections and their discovered tools, without executing anything. */
  discover(input: { ownerId: string; signal?: AbortSignal }): Promise<PluginDiscoverySnapshot>;
  /** Providers and availability for settings UI. */
  providers(): readonly PluginProviderDto[];
  /** Safe connection summaries for one owner. */
  connections(input: { ownerId: string; signal?: AbortSignal }): Promise<readonly PluginConnectionSummary[]>;
  /** Dispose pooled MCP/direct clients. Idempotent. */
  shutdown(): Promise<void>;
}
