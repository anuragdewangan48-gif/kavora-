/**
 * @kavora/human-approval-policy
 *
 * Human-in-the-loop approval policy for AI tool calls.
 *
 * One decision gate — `evaluateStepPolicy` — turns a *proposed* tool step into
 * an *executable* one. It enforces, in order:
 *
 *  1. **Ownership** — the connection must belong to the authenticated owner;
 *     a foreign connection and a missing connection are indistinguishable.
 *  2. **Scope** — every capability the tool declares must be covered by the
 *     connection's granted scopes (provider-aware aliases included).
 *  3. **Fail-safe risk** — effective risk is the most restrictive of adapter
 *     declaration, capability tags, name hints and provider annotations.
 *  4. **Approval** — anything above `read` requires an explicit, per-step
 *     grant from the authenticated user. Model output and tool output can
 *     never mint, broaden, or replay an approval.
 *
 * Zero dependencies. Runs anywhere TypeScript runs.
 */
export * from './types.js';
export * from './risk.js';
export * from './policy.js';
