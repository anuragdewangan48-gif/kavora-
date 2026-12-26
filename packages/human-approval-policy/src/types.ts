/**
 * Public types for the human-approval policy layer.
 *
 * The layer is deliberately framework-free: these types describe only the
 * data policy needs to make a decision. Nothing here imports a runtime
 * dependency — this file is the entire integration surface.
 */

// ============================================================================
// Capabilities
// ============================================================================

/**
 * Coarse, provider-independent capability tags a tool can expose. They feed
 * intent scoring, scope checks, and fail-safe risk classification.
 */
export const CAPABILITY_IDS = [
  'repo.read',
  'repo.write',
  'code.search',
  'issues.read',
  'issues.write',
  'pull-request.read',
  'pull-request.write',
  'db.read',
  'db.write',
  'db.migrate',
  'deploy.read',
  'deploy.write',
  'docs.read',
  'docs.write',
  'design.read',
  'chat.post',
] as const;

export type CapabilityId = (typeof CAPABILITY_IDS)[number];

// ============================================================================
// Risk classes
// ============================================================================

/**
 * Risk classification. Only `read` may execute without explicit user approval.
 * `write` covers issue creation, PRs, row writes, documentation edits and
 * deployments. `destructive` covers deletions, migrations, permission changes
 * and anything irreversible.
 */
export const TOOL_RISK_CLASSES = ['read', 'write', 'destructive'] as const;

export type ToolRiskClass = (typeof TOOL_RISK_CLASSES)[number];

/** True when executing this risk class always needs explicit user approval. */
export function riskRequiresApproval(risk: ToolRiskClass): boolean {
  return risk !== 'read';
}

// ============================================================================
// Ownership
// ============================================================================

/** The authenticated requester whose identity gates every tool call. */
export interface OwnerContext {
  ownerId: string;
  /** Correlation id for logs/traces. Never contains the owner secret. */
  requestId: string;
  /** Coarse rate-limit key (hashed by the caller). Optional. */
  clientKey?: string;
}

// ============================================================================
// Tool descriptors
// ============================================================================

/** Provider annotations as surfaced by MCP tools (`readOnlyHint` etc.). */
export interface ProviderToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
}

/**
 * The discovered tool descriptor policy evaluates. Field-for-field compatible
 * with an MCP tool plus the adapter's own metadata; anything the caller does
 * not know can be omitted except `riskClass`, `capabilities` and `toolName`.
 */
export interface ToolDescriptor {
  /** Provider-native tool name, e.g. `repos.list`. Never model-invented. */
  toolName: string;
  /** Short human label for progress UI. */
  label?: string;
  description?: string;
  /** Adapter-declared risk. A lower bound only — classification can raise it. */
  riskClass: ToolRiskClass;
  capabilities: readonly CapabilityId[];
  /** Adapter-level read-only assertion. */
  readOnly?: boolean;
  /**
   * Adapter-level approval hint. Policy derives the real requirement from the
   * effective risk class and ignores this field — an adapter cannot exempt a
   * write from approval by declaring one.
   */
  requiresApproval?: boolean;
  /** Provider-side annotations (MCP `readOnlyHint` / `destructiveHint`). */
  annotations?: ProviderToolAnnotations;
}

// ============================================================================
// Errors
// ============================================================================

/**
 * Error codes the policy layer can produce. `OWNER_MISMATCH` is deliberately
 * the same error whether a connection does not exist or belongs to someone
 * else — the difference is itself information.
 */
export type PolicyErrorCode =
  | 'OWNER_MISMATCH'
  | 'INSUFFICIENT_SCOPE'
  | 'APPROVAL_REQUIRED'
  | 'APPROVAL_DENIED'
  | 'APPROVAL_INVALID';

/** Safe, structured policy rejection. No secrets, no upstream body, no stack. */
export interface PolicyError {
  code: PolicyErrorCode;
  /** Safe message: no secrets, no upstream body, no stack. */
  message: string;
  providerId?: string;
  toolName?: string;
  stepId?: string;
  /** True when a retry could plausibly succeed. */
  retryable: boolean;
  /** Extra safe context (field paths, limits). */
  details?: Record<string, string | number | boolean>;
}

// ============================================================================
// Approvals
// ============================================================================

/**
 * The only grantor the policy accepts. Approvals are issued by the
 * authenticated human user of the session — never by the model, a tool
 * result, or any other part of the pipeline.
 */
export const APPROVAL_GRANTOR = 'user' as const;

/** A per-step approval decision supplied by the authenticated user. */
export interface ApprovalGrant {
  /** Id of the plan step this grant applies to (the approval key). */
  stepId: string;
  decision: 'approve' | 'deny';
  grantedBy: typeof APPROVAL_GRANTOR;
  grantedAt: string;
  /** Optional human note attached to the decision (bounded length). */
  note?: string;
}

// ============================================================================
// Policy decision types
// ============================================================================

/** Inputs to one policy decision. */
export interface PolicyContext {
  /** The authenticated owner of this request. */
  owner: OwnerContext;
  /** Granted scopes on the target connection. */
  grantedScopes: readonly string[];
  /** Connection owner, verified against the request owner before this runs. */
  connectionOwnerId: string;
  /** Approvals supplied by the authenticated user for this run. */
  approvals: readonly ApprovalGrant[];
}

/** The step policy is asked about. */
export interface PolicyTarget {
  /** Id of the plan step this decision is about (the approval key). */
  stepId: string;
  connectionId: string;
  providerId: string;
  toolName: string;
  tool: ToolDescriptor;
}

export type PolicyOutcome =
  | {
      allow: true;
      riskClass: ToolRiskClass;
      requiresApproval: boolean;
      approved: boolean;
      approval?: ApprovalGrant;
      capabilities: readonly CapabilityId[];
    }
  | { allow: false; error: PolicyError };

/** Human summary of the concrete effect of a step, used in approval prompts. */
export interface ApprovalRequirementDto {
  stepId: string;
  providerId: string;
  toolName: string;
  label: string;
  riskClass: Exclude<ToolRiskClass, 'read'>;
  capabilities: readonly CapabilityId[];
  summary: string;
}
