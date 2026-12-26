/**
 * The policy engine: ownership, scope, risk and approval enforcement.
 *
 * Policy is the only thing that can turn a *proposed* step into an *executable*
 * step. `evaluateStepPolicy` is a pure function of:
 *  - the authenticated owner,
 *  - the connection's stored owner and granted scopes,
 *  - the discovered tool descriptor,
 *  - the user-supplied approval grants for this run.
 *
 * It reads nothing from the model and nothing from a tool result. There is no
 * code path by which tool output or model output can create an approval.
 */
import type {
  ApprovalGrant,
  ApprovalRequirementDto,
  CapabilityId,
  PolicyContext,
  PolicyError,
  PolicyErrorCode,
  PolicyOutcome,
  PolicyTarget,
  ToolRiskClass,
} from './types.js';
import { APPROVAL_GRANTOR } from './types.js';
import { classifyRisk } from './risk.js';

/** Map a capability to the scope names that satisfy it. */
const CAPABILITY_SCOPE_ALIASES: Readonly<Record<CapabilityId, readonly string[]>> = {
  'repo.read': ['repo', 'repo:read', 'public_repo', 'contents:read'],
  'repo.write': ['repo:write', 'contents:write'],
  'code.search': ['repo', 'repo:read', 'code:read', 'search:read'],
  'issues.read': ['issues:read', 'repo', 'repo:read'],
  'issues.write': ['issues:write', 'repo:write'],
  'pull-request.read': ['repo', 'repo:read', 'pull_requests:read'],
  'pull-request.write': ['pull_requests:write', 'repo:write'],
  'db.read': ['database:read', 'db:read'],
  'db.write': ['database:write', 'db:write'],
  'db.migrate': ['database:migrate', 'db:migrate'],
  'deploy.read': ['deployments:read', 'deploy:read'],
  'deploy.write': ['deployments:write', 'deploy:write'],
  'docs.read': ['docs:read', 'read_content'],
  'docs.write': ['docs:write', 'insert_content'],
  'design.read': ['files:read', 'design:read'],
  'chat.post': ['chat:write', 'chat.post'],
};

export function scopesForCapability(capability: CapabilityId): readonly string[] {
  return CAPABILITY_SCOPE_ALIASES[capability] ?? [];
}

/**
 * Provider-specific scope aliases: providers whose OAuth model does not map
 * 1:1 onto capabilities. The API remains the final permission boundary.
 */
const PROVIDER_SCOPE_ALIASES: Readonly<
  Partial<Record<string, Partial<Record<CapabilityId, readonly string[]>>>>
> = {
  // GitHub App permissions are configured on the App itself; OAuth grants only
  // offline_access. GitHub still enforces each selected App permission at its API.
  github: {
    'repo.read': ['offline_access'],
    'code.search': ['offline_access'],
    'issues.read': ['offline_access'],
    'pull-request.read': ['offline_access'],
  },
  // Linear uses the single `read` OAuth scope rather than capability-specific scopes.
  linear: { 'issues.read': ['read'] },
  supabase: { 'db.read': ['database:read', 'organizations:read', 'projects:read'] },
  // These providers configure resource permissions on the OAuth App. The API
  // remains the final permission boundary; accept the provider's identity scope
  // so a connected account can discover its safe read-only tools.
  vercel: { 'deploy.read': ['openid'] },
  figma: { 'design.read': ['file_content:read', 'file_metadata:read'] },
};

/** A capability is granted when any of its accepted scopes is present. */
export function hasCapabilityScope(
  grantedScopes: readonly string[],
  capability: CapabilityId,
  providerId?: string,
): boolean {
  const aliases = [
    ...scopesForCapability(capability),
    ...(providerId ? (PROVIDER_SCOPE_ALIASES[providerId]?.[capability] ?? []) : []),
  ];
  return aliases.some((alias) => grantedScopes.includes(alias));
}

export function materializeErrors(
  code: PolicyErrorCode,
  message: string,
  extra: Partial<PolicyError> = {},
): PolicyError {
  return { code, message, retryable: extra.retryable ?? false, ...extra };
}

/**
 * Decide whether a step may run.
 *
 * Order matters: ownership first (never leak whether a foreign connection
 * exists), then scopes, then risk, then approval.
 */
export function evaluateStepPolicy(context: PolicyContext, target: PolicyTarget): PolicyOutcome {
  if (context.connectionOwnerId !== context.owner.ownerId) {
    // Deliberately the same error whether the connection does not exist or
    // belongs to someone else — the difference is itself information.
    return {
      allow: false,
      error: materializeErrors('OWNER_MISMATCH', 'No usable connection for this request.', {
        providerId: target.providerId,
      }),
    };
  }

  const capabilities = target.tool.capabilities;
  for (const capability of capabilities) {
    if (!hasCapabilityScope(context.grantedScopes, capability, target.providerId)) {
      return {
        allow: false,
        error: materializeErrors(
          'INSUFFICIENT_SCOPE',
          `Connection is not authorized for the "${capability}" capability.`,
          {
            providerId: target.providerId,
            toolName: target.toolName,
            details: { capability },
          },
        ),
      };
    }
  }

  const riskClass = classifyRisk({
    toolName: target.toolName,
    declaredRisk: target.tool.riskClass,
    capabilities,
    readOnly: target.tool.readOnly,
  });
  const requiresApproval = riskClass !== 'read';

  if (!requiresApproval) {
    // A grant attached to a read-only step is meaningless and is rejected: it
    // cannot be used to imply that the user agreed to anything broader.
    if (context.approvals.some((grant) => grant.stepId === target.stepId)) {
      return {
        allow: false,
        error: materializeErrors('APPROVAL_INVALID', 'Malformed approval reference.', {
          providerId: target.providerId,
          toolName: target.toolName,
        }),
      };
    }
    return { allow: true, riskClass, requiresApproval: false, approved: false, capabilities };
  }

  const grant = context.approvals.find((candidate) => candidate.stepId === target.stepId);
  if (!grant) {
    return {
      allow: false,
      error: materializeErrors(
        'APPROVAL_REQUIRED',
        `User approval is required before running "${target.toolName}".`,
        {
          providerId: target.providerId,
          toolName: target.toolName,
          details: { riskClass },
        },
      ),
    };
  }
  if (grant.grantedBy !== APPROVAL_GRANTOR) {
    return {
      allow: false,
      error: materializeErrors('APPROVAL_INVALID', 'Approval must come from the authenticated user.', {
        providerId: target.providerId,
        toolName: target.toolName,
      }),
    };
  }
  if (grant.decision !== 'approve') {
    return {
      allow: false,
      error: materializeErrors('APPROVAL_DENIED', 'The user denied this operation.', {
        providerId: target.providerId,
        toolName: target.toolName,
      }),
    };
  }

  return {
    allow: true,
    riskClass,
    requiresApproval: true,
    approved: true,
    approval: grant,
    capabilities,
  };
}

/**
 * Validate the shape of incoming approvals before they reach policy. Anything
 * not shaped exactly like a user grant is dropped, not coerced.
 */
export function sanitizeApprovalGrants(value: unknown): ApprovalGrant[] {
  if (!Array.isArray(value)) return [];
  const grants: ApprovalGrant[] = [];
  const seen = new Set<string>();
  for (const entry of value.slice(0, 64)) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const stepId = record.stepId;
    const decision = record.decision;
    const grantedBy = record.grantedBy;
    const grantedAt = record.grantedAt;
    if (typeof stepId !== 'string' || !stepId.trim() || stepId.length > 128) continue;
    if (decision !== 'approve' && decision !== 'deny') continue;
    if (grantedBy !== APPROVAL_GRANTOR) continue;
    if (typeof grantedAt !== 'string' || !grantedAt.trim()) continue;
    if (seen.has(stepId)) continue;
    seen.add(stepId);
    grants.push({
      stepId,
      decision,
      grantedBy: APPROVAL_GRANTOR,
      grantedAt,
      ...(typeof record.note === 'string' && record.note.length <= 500
        ? { note: record.note }
        : {}),
    });
  }
  return grants;
}

/** Human summary of the concrete effect of a step, used in approval prompts. */
export function describeApproval(input: {
  stepId: string;
  providerId: string;
  providerDisplayName: string;
  toolName: string;
  toolLabel: string;
  riskClass: Exclude<ToolRiskClass, 'read'>;
  capabilities: readonly CapabilityId[];
  accountLabel?: string;
}): ApprovalRequirementDto {
  const scope = input.accountLabel
    ? `${input.providerDisplayName} (${input.accountLabel})`
    : input.providerDisplayName;
  return {
    stepId: input.stepId,
    providerId: input.providerId,
    toolName: input.toolName,
    label: input.toolLabel,
    riskClass: input.riskClass,
    capabilities: input.capabilities,
    summary: `${input.toolLabel} — ${
      input.riskClass === 'destructive' ? 'destructive action' : 'write'
    } in ${scope}`,
  };
}

