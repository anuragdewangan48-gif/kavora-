# @kavora/human-approval-policy

**Human-in-the-loop approval policy for AI tool calls — where the model can
never approve its own action.**

This is the policy layer that powers [Kavora](https://github.com/areebausaf742-design/kavora-),
extracted as a standalone, zero-dependency TypeScript library. Point it at any
agent, MCP server, or tool-calling pipeline: it decides, per step, whether a
proposed tool call may run — and suspends anything that needs a human.

## Why

AI agents that call tools inherit the model's failure modes: hallucinated
arguments, confused scope, injected instructions. Kavora's answer is that
**policy — not the model — is the authority on what can run**. This package
implements that gate as a pure function with no I/O, no framework, and no
model dependency, so you can drop it into any stack and test it exhaustively.

## The guarantee

> Model output and tool output can never create, broaden, or replay an
> approval. Only the authenticated human user can.

`evaluateStepPolicy` enforces, in order:

1. **Ownership** — the connection must belong to the authenticated owner. A
   foreign connection and a missing connection return the same error, so the
   difference is never observable.
2. **Scope** — every capability the tool declares must be covered by the
   connection's granted scopes, including provider-specific scope aliases.
3. **Fail-safe risk** — effective risk is the most restrictive of the adapter's
   declaration, the tool's capability tags, deletion-implying name hints, and
   MCP-style `readOnlyHint`/`destructiveHint` annotations. Nothing can lower
   risk below what the capabilities imply; a mislabeled adapter cannot sneak a
   write through as read-only.
4. **Approval** — anything above `read` requires an explicit, per-step grant
   from the authenticated user (`APPROVAL_GRANTOR`). Grants for other steps
   cannot be replayed; grants on read-only steps are rejected as malformed.

## Install

```bash
npm install @kavora/human-approval-policy
```

Zero dependencies. TypeScript types included.

## Usage

```ts
import {
  evaluateStepPolicy,
  sanitizeApprovalGrants,
  describeApproval,
} from '@kavora/human-approval-policy';

// 1. Sanitize untrusted approval input before it reaches policy.
//    Anything not shaped exactly like a user grant is dropped, not coerced.
const approvals = sanitizeApprovalGrants(requestBody.approvals);

// 2. Evaluate the proposed step.
const outcome = evaluateStepPolicy(
  {
    owner: { ownerId: session.userId, requestId: request.id },
    connectionOwnerId: connection.ownerId, // from your storage
    grantedScopes: connection.scopes,      // from your storage
    approvals,
  },
  {
    stepId: planStep.id,
    connectionId: planStep.connectionId,
    providerId: 'github',
    toolName: 'issues.create',
    tool: {
      toolName: 'issues.create',
      riskClass: 'write',           // adapter's declared lower bound
      capabilities: ['issues.write'],
    },
  },
);

if (!outcome.allow) {
  // outcome.error.code:
  //   OWNER_MISMATCH      — connection is not the requester's (or does not exist)
  //   INSUFFICIENT_SCOPE  — connection lacks a capability the tool declares
  //   APPROVAL_REQUIRED   — suspend the step and ask the user
  //   APPROVAL_DENIED     — the user said no
  //   APPROVAL_INVALID    — malformed, foreign, or replayed approval
  throw new PluginError(outcome.error);
}

if (outcome.requiresApproval && outcome.approved) {
  // The user approved exactly this step. Run it, then record the audit trail.
}

// 3. Render the approval prompt from the tool descriptor, never from model text.
const prompt = describeApproval({
  stepId: planStep.id,
  providerId: 'github',
  providerDisplayName: 'GitHub',
  toolName: 'issues.create',
  toolLabel: 'Create issue',
  riskClass: 'write',
  capabilities: ['issues.write'],
  accountLabel: 'octocat',
});
// prompt.summary → "Create issue — write in GitHub (octocat)"
```

### Risk classification

```ts
import { classifyRisk, requiresApprovalFor } from '@kavora/human-approval-policy';

classifyRisk({
  toolName: 'repo.delete',
  declaredRisk: 'read',                    // the adapter lies
  capabilities: ['repo.read'],             // no write capabilities
});
// → 'destructive' (name hint escalates; the lie cannot lower it)
```

Classification is fail-safe by design:

- Capability tags (`db.migrate` → destructive; `*.write`, `chat.post` → write)
- Name hints (`delete`, `remove`, `drop`, `destroy`, `revoke`, `migrate`,
  `truncate` as name segments → destructive)
- MCP annotations (`destructiveHint: true` → destructive; `readOnlyHint: false`
  → at least write)
- The adapter's declared risk can raise, never lower
- `readOnly: true` may clear a name-hint escalation **only** when capability
  tags carry no write/destructive capability and annotations agree

## Building an adapter

Adapters declare, per tool: a provider-native `toolName`, a declared
`riskClass` (honest lower bound), the `capabilities` it exercises, and
optionally `readOnly` and MCP-style `annotations`. Policy does the rest — you
do not re-implement approval. `scopesForCapability` and `hasCapabilityScope`
help you map provider scopes to capabilities and request least privilege.

If your provider's OAuth model doesn't map 1:1 onto capabilities, extend the
provider alias table in `policy.ts` (PRs welcome) — the provider's API remains
the final permission boundary regardless.

## Testing your integration

The library ships with property-based tests (fast-check) proving the core
invariant: **no value of `grantedBy`, no injected prose, and no annotation
combination can authorize a write without a user grant**. Copy
`test/policy.test.ts` and add the same properties to your own pipeline: feed
model-generated "approvals" through `sanitizeApprovalGrants` and assert policy
rejects them.

```bash
npm test        # in this package: vitest, property + unit tests
```

## API

| Export | Purpose |
| --- | --- |
| `evaluateStepPolicy(context, target)` | The decision gate. Pure; returns allow + risk/approval info or a structured error. |
| `sanitizeApprovalGrants(value)` | Drop (never coerce) malformed approval input; caps at 64 grants, dedupes by step. |
| `describeApproval(input)` | Human summary of a step's concrete effect for approval prompts. |
| `classifyRisk(input)` | Fail-safe effective risk class. |
| `maxRisk(a, b)` / `requiresApprovalFor(risk)` / `riskRequiresApproval(risk)` | Risk helpers. |
| `scopesForCapability(cap)` / `hasCapabilityScope(scopes, cap, providerId?)` | Capability ↔ scope mapping with provider aliases. |
| `materializeErrors(code, message, extra?)` | Build a structured `PolicyError`. |
| `APPROVAL_GRANTOR` | The only accepted grantor: `'user'`. |
| Types | `PolicyContext`, `PolicyTarget`, `PolicyOutcome`, `PolicyError`, `ApprovalGrant`, `ApprovalRequirementDto`, `ToolDescriptor`, `CapabilityId`, `ToolRiskClass`, `OwnerContext`, … |

All functions are pure and synchronous — trivially testable, trivially
auditable.

## Origin and stability

Extracted from Kavora's production policy layer
([`src/server/plugins/policy`](https://github.com/areebausaf742-design/kavora-/tree/main/src/server/plugins/policy)),
which gates every tool call in Kavora's orchestration runtime. The Kavora app
is the reference integration.

Pre-1.0: expect minor API adjustments. The invariants above do not change.

## License

[MIT](../../LICENSE) © Kavora contributors
