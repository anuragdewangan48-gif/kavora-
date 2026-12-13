/**
 * The central router: intent → candidates → plan.
 *
 * Deterministic, bounded and inspectable. Every candidate is a real registry
 * tool from an owner-verified connection, and every argument is either typed by
 * the user or bound from a dependency. Anything that cannot be sourced becomes a
 * clarification instead of a guess.
 *
 * A model-assisted planner can be layered on top later by producing a
 * {@link ProposedPlan}; `buildPlan` re-validates it identically, so the model can
 * never widen what is executable.
 */
import type {
  ApprovalGrant,
  CapabilityId,
  ExecutionPlan,
  ExecutionPlanStep,
  PluginErrorCode,
  PluginExecutionLimits,
  PluginProviderDto,
  PluginToolRegistryView,
  ProviderId,
  ServerConnectionIdentity,
} from '@/server/plugins/contracts';
import type { GitHubRepository } from '@/features/plugins/github-starter';
import { GITHUB_REVIEW_READS, scopeGitHubTools } from '@/server/plugins/github-review';
import { analyzeIntent, type IntentAnalysis } from './intent';
import { selectTools, unsatisfiedCapabilities, MAX_PLAN_STEPS } from './selector';
import { buildPlan, clarificationPlan, proposeFromCandidates } from './planner';
import {
  bindResourceArgs,
  clarificationQuestion,
  extractResourceHints,
  resourceKindFor,
} from './resource';
import { getCatalogEntry } from '@/server/plugins/registry/registry';

export interface RouteInput {
  userMessage: string;
  ownerId: string;
  traceId: string;
  planId: string;
  /** Views for the owner's usable connections, discovered upstream. */
  views: readonly PluginToolRegistryView[];
  connections: ReadonlyMap<string, ServerConnectionIdentity>;
  providers: readonly PluginProviderDto[];
  approvals: readonly ApprovalGrant[];
  pinnedProviders?: readonly ProviderId[];
  githubReview?: GitHubRepository;
  limits?: Partial<PluginExecutionLimits>;
  now?: () => number;
}

export interface RouteOutcome {
  intent: IntentAnalysis;
  plan: ExecutionPlan;
  runnable: readonly ExecutionPlanStep[];
  awaitingApproval: readonly ExecutionPlanStep[];
  /** Candidate labels for the trace (safe). */
  selectedLabels: readonly string[];
  considered: number;
  /** Providers with a registered but unusable/absent connection. */
  unavailableProviders: readonly ProviderId[];
}

export const DEFAULT_MAX_PLAN_STEPS = MAX_PLAN_STEPS;

/**
 * Route a request to a plan.
 *
 * Order of decisions:
 *  1. Is any provider relevant at all? (no → inert, empty plan)
 *  2. Are the relevant providers connected? (no → inert with a safe notice)
 *  3. Does the intent need a capability no provider offers? (→ no-matching-tool)
 *  4. Can required arguments be sourced for a candidate? (no → clarification)
 *  5. Otherwise: bounded plan.
 */
export function routeRequest(input: RouteInput): RouteOutcome {
  const now = input.now ?? (() => Date.now());
  const intent = analyzeIntent(input.userMessage);
  const providerIds = new Set(input.views.map((view) => view.provider.providerId));

  // Pinned providers narrow the field even when discovery has nothing for them;
  // report them as unavailable rather than silently substituting another provider.
  const unavailableProviders = (input.pinnedProviders ?? []).filter(
    (providerId) => !providerIds.has(providerId),
  );

  const emptyPlan = (reason: string, rejected: ExecutionPlan['rejected'][number][] = []) =>
    clarificationPlan(
      {
        planId: input.planId,
        traceId: input.traceId,
        intent,
        viewsByConnection: new Map(),
        connections: input.connections,
        providers: input.providers,
        ownerId: input.ownerId,
        now,
      },
      reason,
      rejected,
    );

  if (input.views.length === 0) {
    const hinted = intent.providerHints[0];
    const label = hinted ? (getCatalogEntry(hinted)?.displayName ?? hinted) : 'a connected provider';
    return {
      intent,
      plan: emptyPlan(
        `No connected provider is available for this request. Connect ${label} to let Kavora inspect it. Nothing was read or changed.`,
        [],
      ),
      runnable: [],
      awaitingApproval: [],
      selectedLabels: [],
      considered: 0,
      unavailableProviders,
    };
  }

  if (intent.capabilities.length === 0 && intent.providerHints.length === 0) {
    // No plugin-relevant signal: stay inert. This is the common case and must
    // never add latency or prompt weight to an ordinary chat turn.
    const plan = emptyPlan('', []);
    return {
      intent,
      plan: { ...plan, needsClarification: false, clarification: undefined },
      runnable: [],
      awaitingApproval: [],
      selectedLabels: [],
      considered: 0,
      unavailableProviders,
    };
  }

  const repository = input.githubReview;
  const selection = selectTools({
    intent,
    views: scopeGitHubTools(input.views, repository),
    providers: input.providers,
    pinnedProviders: input.pinnedProviders,
  });

  if (selection.candidates.length === 0) {
    return {
      intent,
      plan: emptyPlan(
        'No connected provider exposes a tool that can answer this request. Nothing was read or changed.',
        [{ proposal: 'intent', reason: 'No matching tool.', code: 'NO_MATCHING_TOOL' }],
      ),
      runnable: [],
      awaitingApproval: [],
      selectedLabels: [],
      considered: selection.considered,
      unavailableProviders,
    };
  }

  const unsatisfied: CapabilityId[] = unsatisfiedCapabilities(intent, selection.candidates);
  const resourceHints = repository ?? extractResourceHints(input.userMessage);

  // Argument binding and ambiguity checks run on the top candidate (the one that
  // would actually be planned first) — that is the call whose arguments matter.
  const top = selection.candidates[0];
  const binding = bindResourceArgs(top.tool, resourceHints, intent.terms);
  if (binding.missing.length > 0) {
    const providerLabel =
      getCatalogEntry(top.providerId)?.displayName ?? String(top.providerId);
    const question = clarificationQuestion(
      providerLabel,
      binding.missing,
      top.tool.riskClass === 'read' ? 'read' : 'write',
    );
    const code: PluginErrorCode = binding.missing.some(
      (entry) => resourceKindFor(entry.param) === 'slug' || resourceKindFor(entry.param) === 'repo',
    )
      ? 'AMBIGUOUS_RESOURCE'
      : 'INVALID_TOOL_ARGUMENTS';
    return {
      intent,
      plan: emptyPlan(
        question ?? `Which ${providerLabel} resource should I use? Nothing was read or changed.`,
        [
          {
            proposal: `${top.providerId}.${top.tool.toolName}`,
            reason: `Missing required input: ${binding.missing.map((entry) => entry.kind).join(', ')}.`,
            code,
          },
        ],
      ),
      runnable: [],
      awaitingApproval: [],
      selectedLabels: [],
      considered: selection.considered,
      unavailableProviders,
    };
  }

  // Bind args for every candidate so the planner validates real values. A
  // candidate whose required inputs cannot be sourced is dropped rather than
  // executed with invalid arguments; when nothing survives, the user is asked.
  const bindings = selection.candidates.map((candidate) => {
    const binding = bindResourceArgs(candidate.tool, resourceHints, intent.terms);
    return { candidate, binding };
  });
  const bindable = bindings.filter((entry) => entry.binding.missing.length === 0);
  if (bindable.length === 0) {
    const firstMissing = bindings[0]?.binding.missing ?? [];
    const providerLabel = getCatalogEntry(selection.candidates[0].providerId)?.displayName ?? 'the provider';
    return {
      intent,
      plan: emptyPlan(
        clarificationQuestion(
          providerLabel,
          firstMissing,
          selection.candidates[0].tool.riskClass === 'read' ? 'read' : 'write',
        ) ?? `Which ${providerLabel} resource should I use? Nothing was read or changed.`,
        bindings.flatMap((entry) =>
          entry.binding.missing.length === 0
            ? []
            : [
                {
                  proposal: `${entry.candidate.providerId}.${entry.candidate.tool.toolName}`,
                  reason: `Missing required input: ${entry.binding.missing
                    .map((missing) => missing.kind)
                    .join(', ')}.`,
                  code: 'INVALID_TOOL_ARGUMENTS' as PluginErrorCode,
                },
              ],
        ),
      ),
      runnable: [],
      awaitingApproval: [],
      selectedLabels: [],
      considered: selection.considered,
      unavailableProviders,
    };
  }

  const candidatesWithArgs = bindable.map(({ candidate, binding }) => ({
    ...candidate,
    args: binding.args,
  }));

  if (repository) {
    // Place the potentially long list of issues last in the bounded findings block.
    candidatesWithArgs.sort(
      (a, b) =>
        GITHUB_REVIEW_READS.indexOf(a.tool.toolName) - GITHUB_REVIEW_READS.indexOf(b.tool.toolName),
    );
  }
  const proposal = proposeFromCandidates(
    intent,
    candidatesWithArgs as Parameters<typeof proposeFromCandidates>[1],
    Math.min(input.limits?.maxSteps ?? DEFAULT_MAX_PLAN_STEPS, DEFAULT_MAX_PLAN_STEPS),
  );

  // Put the bound args onto the proposal (proposeFromCandidates is arg-agnostic).
  for (const step of proposal.steps) {
    const candidate = candidatesWithArgs.find(
      (entry) => entry.tool.toolName === step.toolName && entry.connectionId === step.connectionId,
    );
    if (candidate) {
      step.args = { ...candidate.args, ...step.args };
    }
  }

  // A repository review verifies access first: every read shares one credential
  // and one repository, so the metadata read gates the rest. When GitHub cannot
  // serve the repository (401/403/404), the review stops after that single
  // check instead of fanning out into four identical failures; once access is
  // confirmed, the file, directory and issue reads still run concurrently.
  if (repository) {
    const access = proposal.steps.find((step) => step.toolName === 'repos.get');
    if (access) {
      for (const step of proposal.steps) {
        if (step.id === access.id || step.dependsOn.includes(access.id)) continue;
        step.dependsOn = [access.id, ...step.dependsOn];
      }
    }
  }

  const outcome = buildPlan(
    {
      planId: input.planId,
      traceId: input.traceId,
      intent,
      viewsByConnection: new Map(input.views.map((view) => [view.connectionId, view])),
      connections: input.connections,
      providers: input.providers,
      approvals: input.approvals,
      ownerId: input.ownerId,
      maxSteps: proposal.steps.length,
      now,
    },
    { intent: intent.text, steps: proposal.steps },
  );

  const rejected = [...proposal.rejected, ...outcome.plan.rejected];

  // Unsatisfied primary capabilities are reported but do not block a plan that
  // still does something useful: partial coverage is surfaced in the digest.
  const plan: ExecutionPlan = {
    ...outcome.plan,
    rejected,
    needsClarification: false,
    ...(outcome.runnable.length === 0 && outcome.awaitingApproval.length === 0
      ? {
          needsClarification: true,
          clarification:
            unsatisfied.length > 0
              ? 'The connected provider cannot answer this request with the permissions it has. Nothing was read or changed.'
              : 'No executable step remains after validation. Nothing was read or changed.',
        }
      : {}),
  };

  return {
    intent,
    plan,
    runnable: outcome.runnable,
    awaitingApproval: outcome.awaitingApproval,
    selectedLabels: outcome.runnable.map((step) => `${step.providerId}.${step.toolName}`),
    considered: selection.considered,
    unavailableProviders,
  };
}
