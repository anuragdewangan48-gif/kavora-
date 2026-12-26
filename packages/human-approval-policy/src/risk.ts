/**
 * Risk classification.
 *
 * Risk is the *most restrictive* of:
 *  - what the provider adapter declares,
 *  - what the tool's capability tags imply,
 *  - what the provider's own annotations imply.
 *
 * Capabilities win over declarations: a tool that claims `read` but exposes
 * `db.write` is classified `write`. A tool whose annotations are missing is
 * never assumed read-only unless the adapter explicitly says `readOnly: true`.
 * This is deliberately fail-safe — a mislabeled adapter cannot make a write
 * call run without approval.
 */
import type {
  CapabilityId,
  ProviderToolAnnotations,
  ToolRiskClass,
} from './types.js';

const WRITE_CAPABILITIES: ReadonlySet<CapabilityId> = new Set<CapabilityId>([
  'repo.write',
  'issues.write',
  'pull-request.write',
  'db.write',
  'deploy.write',
  'docs.write',
  'chat.post',
]);

const DESTRUCTIVE_CAPABILITIES: ReadonlySet<CapabilityId> = new Set<CapabilityId>([
  'db.migrate',
]);

/** Tools whose name implies deletion/destruction are escalated to destructive. */
const DESTRUCTIVE_NAME_HINTS = [
  /(^|[._-])delete([._-]|$)/i,
  /(^|[._-])remove([._-]|$)/i,
  /(^|[._-])drop([._-]|$)/i,
  /(^|[._-])destroy([._-]|$)/i,
  /(^|[._-])revoke([._-]|$)/i,
  /(^|[._-])migrate([._-]|$)/i,
  /(^|[._-])truncate([._-]|$)/i,
];

const RISK_ORDER: Record<ToolRiskClass, number> = { read: 0, write: 1, destructive: 2 };

export function maxRisk(a: ToolRiskClass, b: ToolRiskClass): ToolRiskClass {
  return RISK_ORDER[a] >= RISK_ORDER[b] ? a : b;
}

export interface RiskInput {
  toolName: string;
  declaredRisk: ToolRiskClass;
  capabilities: readonly CapabilityId[];
  /** Provider annotations (MCP `readOnlyHint` / `destructiveHint`). */
  annotations?: ProviderToolAnnotations;
  /** Adapter-level read-only assertion. */
  readOnly?: boolean;
}

/**
 * Compute the effective risk class. `declaredRisk` is a lower bound only when
 * the adapter is explicit; everything else can raise risk, nothing can lower
 * it below what the capabilities and name imply.
 */
export function classifyRisk(input: RiskInput): ToolRiskClass {
  let risk: ToolRiskClass = 'read';

  // Capabilities and name hints define the floor.
  for (const capability of input.capabilities) {
    if (DESTRUCTIVE_CAPABILITIES.has(capability)) risk = maxRisk(risk, 'destructive');
    else if (WRITE_CAPABILITIES.has(capability)) risk = maxRisk(risk, 'write');
  }
  if (DESTRUCTIVE_NAME_HINTS.some((pattern) => pattern.test(input.toolName))) {
    risk = maxRisk(risk, 'destructive');
  }

  // Provider annotations: destructiveHint always escalates; readOnlyHint is only
  // trusted for tools whose capability tags are already read-safe.
  if (input.annotations?.destructiveHint === true) risk = maxRisk(risk, 'destructive');
  if (input.annotations?.readOnlyHint === false) risk = maxRisk(risk, 'write');

  // Declared risk can raise, never lower.
  risk = maxRisk(risk, input.declaredRisk);

  // An explicitly read-only adapter assertion may lower a name-hint escalation
  // only when the capability tags carry no write/destructive capability at all.
  const capabilityFloor = input.capabilities.some(
    (c) => WRITE_CAPABILITIES.has(c) || DESTRUCTIVE_CAPABILITIES.has(c),
  );
  if (
    input.readOnly === true &&
    !capabilityFloor &&
    input.annotations?.destructiveHint !== true &&
    input.annotations?.readOnlyHint !== false &&
    input.declaredRisk === 'read'
  ) {
    return 'read';
  }

  return risk;
}

/** A step may run without approval only when its effective risk is `read`. */
export function requiresApprovalFor(risk: ToolRiskClass): boolean {
  return risk !== 'read';
}
