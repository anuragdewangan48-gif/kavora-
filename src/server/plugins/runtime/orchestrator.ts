/**
 * Central plugin orchestrator.
 *
 * One call drives the whole lifecycle:
 *
 *   planning → discovering → selecting → (awaiting-approval) → running
 *            → verifying → completed | partially-completed | failed | cancelled
 *
 * Responsibilities split cleanly:
 *  - `PluginToolRegistry` discovers and caches tools per owner+connection,
 *  - `routeRequest` performs intent analysis, selection and plan validation,
 *  - `executePlan` runs the DAG with bounded concurrency, retries and timeouts,
 *  - `verification` turns untrusted output into verified, deduplicated findings,
 *  - this module owns identity, ordering, budget enforcement and the result shape.
 *
 * It never reads or writes tokens, never trusts model or tool text, and never
 * executes a step that policy, ownership or schema validation did not approve.
 */
import type {
  ApprovalGrant,
  EvidenceReference,
  ExecutionPlan,
  ExecutionPlanStep,
  PluginConnectionDto,
  PluginConnectionSummary,
  PluginDiscoverySnapshot,
  PluginExecutionLimits,
  PluginFinding,
  PluginInvokeInput,
  PluginOrchestrateInput,
  PluginOrchestrateResult,
  PluginOrchestratorRuntime,
  PluginProviderAdapter,
  PluginProviderDto,
  PluginRunResult,
  PluginToolRegistryView,
  ProposedPlan,
  ProviderId,
  ServerConnectionIdentity,
  StructuredPluginError,
} from '@/server/plugins/contracts';
import { sanitizeApprovalGrants } from '@/server/plugins/policy/policy';
import { PluginToolRegistry, summarizeConnections } from '@/server/plugins/registry/registry';
import { PROVIDER_IDS } from '@/features/plugins/contracts';
import { analyzeIntent } from '@/server/plugins/routing/intent';
import { routeRequest } from '@/server/plugins/routing/router';
import { buildPlan, toPlanDtoSteps } from '@/server/plugins/routing/planner';
import { ConcurrencyGate } from './limiter';
import { ExecutionTracer, traceError, type ExecutionEventSink } from './tracing';
import { executePlan } from './executor';
import { createAdapterCredentialResolver, type CredentialResolver } from './credentials';
import { createToolExecutionAuditor, type ToolExecutionAuditSink } from './audit';
import { scrubStructuredError } from './redact';
import {
  boundEvidence,
  buildPromptBlock,
  dedupeFindings,
  extractFindings,
  type FindingExtractionInput,
} from './verification';

/**
 * Default limits. Every value is intentionally small: a plugin run must never
 * dominate one chat turn's latency, and must never fan out unboundedly.
 */
export const DEFAULT_EXECUTION_LIMITS: PluginExecutionLimits = Object.freeze({
  /** Steps in one plan. */
  maxSteps: 6,
  /** Concurrent steps regardless of provider. */
  maxConcurrentSteps: 4,
  /** Concurrent steps against one provider. */
  maxConcurrentPerProvider: 3,
  /** Concurrent steps across all of one owner's requests in this process. */
  maxConcurrentPerOwner: 6,
  /** Per-tool-call timeout. A hung provider (e.g. GitHub) fails its step here. */
  stepTimeoutMs: 10_000,
  /** Whole-run ceiling (discovery + planning + execution). */
  runTimeoutMs: 30_000,
  /** Retries after the first attempt. */
  maxRetries: 1,
  /** Serialized tool output cap. */
  maxToolOutputBytes: 64_000,
  /** Evidence items kept. */
  maxEvidenceItems: 24,
});

/** Total characters allowed in the untrusted prompt block. */
export const MAX_PROMPT_BLOCK_CHARS = 6_000;

export interface CreateRuntimeOptions {
  adapters?: readonly PluginProviderAdapter[];
  /** Adapter credential hook override (tests, custom credential stores). */
  credentialResolver?: CredentialResolver;
  registry?: PluginToolRegistry;
  gate?: ConcurrencyGate;
  limits?: Partial<PluginExecutionLimits>;
  /** Receives every progress event, for streaming into an HTTP response. */
  onEvent?: ExecutionEventSink;
  /**
   * Receives one event per executed tool step (success and failure) for the
   * `kavora_plugin_connection_events` audit table. Defaults to a bounded
   * PostgREST insert; injectable for tests.
   */
  auditSink?: ToolExecutionAuditSink;
  now?: () => number;
  /**
   * Resolves the owner's connections using the adapters. Defaults to calling
   * each adapter's `listConnections`. Injectable for caching or DB-backed stores.
   */
  listConnections?: (input: {
    ownerId: string;
    adapters: ReadonlyMap<ProviderId, PluginProviderAdapter>;
    signal?: AbortSignal;
  }) => Promise<readonly ServerConnectionIdentity[]>;
}

function mergeLimits(overrides?: Partial<PluginExecutionLimits>): PluginExecutionLimits {
  const limits = { ...DEFAULT_EXECUTION_LIMITS, ...(overrides ?? {}) };
  const positive = (value: number): number =>
    Number.isFinite(value) && value > 0 ? Math.floor(value) : 1;
  return {
    maxSteps: Math.min(positive(limits.maxSteps), 12),
    maxConcurrentSteps: Math.min(positive(limits.maxConcurrentSteps), 12),
    maxConcurrentPerProvider: Math.min(positive(limits.maxConcurrentPerProvider), 8),
    maxConcurrentPerOwner: Math.min(positive(limits.maxConcurrentPerOwner), 24),
    stepTimeoutMs: Math.min(positive(limits.stepTimeoutMs), 60_000),
    runTimeoutMs: Math.min(positive(limits.runTimeoutMs), 120_000),
    maxRetries: Math.min(Math.max(0, Math.floor(limits.maxRetries)), 3),
    maxToolOutputBytes: Math.min(positive(limits.maxToolOutputBytes), 1_000_000),
    maxEvidenceItems: Math.min(positive(limits.maxEvidenceItems), 100),
  };
}

function toConnectionDto(identity: ServerConnectionIdentity): PluginConnectionDto {
  return {
    connectionId: identity.connectionId,
    providerId: identity.providerId,
    label: identity.accountLabel ?? `${identity.providerId} connection`,
    state: identity.state,
    ...(identity.accountLabel ? { accountLabel: identity.accountLabel } : {}),
    grantedScopes: identity.grantedScopes,
    createdAt: identity.createdAt,
    ...(identity.expiresAt ? { expiresAt: identity.expiresAt } : {}),
  };
}

/** Validate the owner context before anything else runs. */
function assertOwner(owner: PluginOrchestrateInput['owner']): StructuredPluginError | undefined {
  if (!owner || typeof owner.ownerId !== 'string' || !owner.ownerId.trim()) {
    return traceError('INVALID_REQUEST', 'An authenticated owner is required.');
  }
  if (owner.ownerId.length > 200) {
    return traceError('INVALID_REQUEST', 'Owner identifier is invalid.');
  }
  return undefined;
}

/** Per-phase timings accumulated during a run; `totalMs` is added when the result is built. */
type RunTimings = Omit<PluginRunResult['timings'], 'totalMs'>;

interface DiscoveryOutcome {
  connections: Map<string, ServerConnectionIdentity>;
  views: PluginToolRegistryView[];
  errors: StructuredPluginError[];
}

export function createPluginRuntime(options: CreateRuntimeOptions = {}): PluginOrchestratorRuntime & {
  /** Test hook: the underlying registry (cache isolation assertions). */
  readonly registry: PluginToolRegistry;
  readonly gate: ConcurrencyGate;
} {
  const now = options.now ?? (() => Date.now());
  const adapterMap = new Map<ProviderId, PluginProviderAdapter>(
    (options.adapters ?? []).map((adapter) => [adapter.providerId, adapter]),
  );
  const registry = options.registry ?? new PluginToolRegistry({ now });
  const limits = mergeLimits(options.limits);
  const gate =
    options.gate ??
    new ConcurrencyGate({
      perOwner: limits.maxConcurrentPerOwner,
      perProvider: limits.maxConcurrentPerProvider,
      now,
    });
  const resolveCredential =
    options.credentialResolver ?? createAdapterCredentialResolver(adapterMap);
  const auditSink: ToolExecutionAuditSink =
    options.auditSink ?? createToolExecutionAuditor();

  const defaultListConnections = async (input: {
    ownerId: string;
    adapters: ReadonlyMap<ProviderId, PluginProviderAdapter>;
    signal?: AbortSignal;
  }): Promise<readonly ServerConnectionIdentity[]> => {
    const results = await Promise.all(
      [...input.adapters.values()].map(async (adapter) => {
        try {
          return await adapter.listConnections({ ownerId: input.ownerId, signal: input.signal });
        } catch {
          // A broken adapter must not fail discovery for every provider; the
          // provider simply does not appear.
          return [] as ServerConnectionIdentity[];
        }
      }),
    );
    return results.flat().filter((identity) => identity.ownerId === input.ownerId);
  };

  const listConnectionsImpl = options.listConnections ?? defaultListConnections;

  async function discover(
    ownerId: string,
    signal: AbortSignal | undefined,
    tracer: ExecutionTracer,
    forProviders?: ReadonlySet<ProviderId>,
  ): Promise<DiscoveryOutcome> {
    const errors: StructuredPluginError[] = [];
    const connections = new Map<string, ServerConnectionIdentity>();
    const views: PluginToolRegistryView[] = [];

    let identities: readonly ServerConnectionIdentity[];
    try {
      identities = await listConnectionsImpl({ ownerId, adapters: adapterMap, signal });
    } catch {
      return {
        connections,
        views,
        errors: [traceError('PROVIDER_UNAVAILABLE', 'Connection lookup failed.', { retryable: true })],
      };
    }

    // Ownership is re-asserted: an adapter returning another owner's identity is
    // a bug or an attack, and either way the connection is dropped.
    const usable = identities.filter(
      (identity) =>
        identity &&
        typeof identity.connectionId === 'string' &&
        identity.ownerId === ownerId &&
        (!forProviders || forProviders.has(identity.providerId)),
    );
    for (const identity of usable) connections.set(identity.connectionId, identity);

    const discoverable = usable.filter((identity) => identity.state === 'connected');
    const settled = await Promise.all(
      discoverable.map(async (identity) => {
        const adapter = adapterMap.get(identity.providerId);
        if (!adapter) {
          return {
            error: traceError('ADAPTER_UNAVAILABLE', 'No adapter is registered for this provider.', {
              providerId: identity.providerId,
            }),
          } as const;
        }
        const result = await registry.discover({
          ownerId,
          connection: identity,
          adapter,
          signal,
          allowCache: true,
          now: now(),
        });
        if (!result.ok) return { error: result.error } as const;
        return { view: result.view } as const;
      }),
    );

    for (const entry of settled) {
      if ('error' in entry) {
        if (entry.error) errors.push(entry.error);
        continue;
      }
      if (!entry.view) continue;
      views.push(entry.view);
      tracer.discovery({
        providerId: entry.view.provider.providerId,
        connectionId: entry.view.connectionId,
        toolCount: entry.view.tools.length,
        fromCache: entry.view.fromCache,
      });
    }

    return { connections, views, errors };
  }

  function toSnapshot(discovery: DiscoveryOutcome): PluginDiscoverySnapshot {
    return { connectionCount: discovery.connections.size, views: discovery.views };
  }

  /** Owner-verified discovery without planning or executing anything. */
  async function discoverForOwner(input: {
    ownerId: string;
    signal?: AbortSignal;
  }): Promise<PluginDiscoverySnapshot> {
    if (!input?.ownerId) return { connectionCount: 0, views: [] };
    const tracer = new ExecutionTracer(`plg_${crypto.randomUUID()}`, options.onEvent, now);
    tracer.lifecycle('discovering');
    try {
      return toSnapshot(await discover(input.ownerId, input.signal, tracer));
    } catch {
      // Discovery failures are never fatal: the caller sees no connections.
      return { connectionCount: 0, views: [] };
    }
  }

  /** A run that executed nothing: suspended for approval, inert, or rejected. */
  function suspendedResult(input: {
    traceId: string;
    publicPlan: PluginRunResult['plan'];
    state: PluginRunResult['state'];
    digest: string;
    errors: readonly StructuredPluginError[];
    pendingApprovals: PluginRunResult['pendingApprovals'];
    timings: RunTimings;
    startedAt: number;
    tracer: ExecutionTracer;
    discovery: DiscoveryOutcome;
  }): PluginOrchestrateResult {
    const stepCount = input.publicPlan.steps.length;
    input.tracer.lifecycle(input.state, input.tracer.elapsedMs);
    input.tracer.summary({
      state: input.state,
      stepCount,
      succeeded: 0,
      failed: 0,
      skipped: stepCount,
      errors: input.errors,
    });
    return {
      result: {
        traceId: input.traceId,
        plan: input.publicPlan,
        state: input.state,
        findings: [],
        evidence: [],
        digest: input.digest,
        errors: input.errors,
        pendingApprovals: input.pendingApprovals,
        timings: { ...input.timings, totalMs: now() - input.startedAt },
      },
      events: [...input.tracer.snapshot()],
      discovery: toSnapshot(input.discovery),
    };
  }

  /**
   * Execute an already validated plan and turn its untrusted output into
   * verified findings, bounded evidence and the prompt block. `orchestrate` and
   * `invoke` share this tail so a model-proposed call is treated exactly like a
   * router-produced one.
   */
  async function executeAndVerify(input: {
    traceId: string;
    planId: string;
    publicPlan: PluginRunResult['plan'];
    executionPlan: ExecutionPlan;
    owner: PluginOrchestrateInput['owner'];
    signal: AbortSignal;
    runLimits: PluginExecutionLimits;
    timings: RunTimings;
    errors: StructuredPluginError[];
    startedAt: number;
    tracer: ExecutionTracer;
    discovery: DiscoveryOutcome;
  }): Promise<PluginOrchestrateResult> {
    const { tracer, executionPlan, runLimits } = input;
    tracer.lifecycle('running');
    const execStart = now();
    const outcome = await executePlan(executionPlan, {
      owner: input.owner,
      adapters: adapterMap,
      connections: input.discovery.connections,
      gate,
      limits: runLimits,
      tracer,
      signal: input.signal,
      now,
      audit: auditSink,
      getCredential: resolveCredential,
    });
    input.timings.executionMs = now() - execStart;
    // Execution errors originate in adapters; scrub before they can reach a
    // log, a trace event, or the model-facing result.
    input.errors.push(...outcome.errors.map(scrubStructuredError));

    tracer.lifecycle('verifying');
    const verifyStart = now();
    const extraction: FindingExtractionInput[] = [];
    for (const step of executionPlan.steps) {
      const result = outcome.results.get(step.id);
      if (!result?.ok) continue;
      extraction.push({
        stepId: step.id,
        providerId: step.providerId,
        toolName: step.toolName,
        data: result.data,
        evidenceIds: result.evidence.map((item) => item.id),
      });
    }

    const rawFindings: PluginFinding[] = [];
    let suspicious = 0;
    for (const entry of extraction) {
      const extracted = extractFindings(entry);
      rawFindings.push(...extracted.findings);
      suspicious += extracted.suspicious;
    }
    const deduped = dedupeFindings(rawFindings);
    const findings = deduped.findings;

    const bounded = boundEvidence({
      evidence: dedupeEvidence(outcome.evidence),
      maxItems: runLimits.maxEvidenceItems,
      maxChars: 4_000,
    });
    input.timings.verificationMs = now() - verifyStart;

    tracer.verification({
      findingsKept: findings.length,
      findingsDropped: rawFindings.length - findings.length,
      duplicatesRemoved: deduped.removed,
      suspiciousFindings: suspicious,
    });

    const interrupted = outcome.cancelled || (outcome.succeeded === 0 && outcome.failed === 0 && outcome.skipped > 0);
    const state: PluginRunResult['state'] =
      interrupted && !input.signal.aborted
        ? 'failed'
        : outcome.cancelled || input.signal.aborted
          ? 'cancelled'
          : outcome.failed > 0 || outcome.skipped > 0
            ? outcome.succeeded > 0
              ? 'partially-completed'
              : 'failed'
            : 'completed';

    const digest = buildDigest({
      plan: executionPlan,
      outcome,
      findings: findings.length,
      duplicates: deduped.removed,
      suspicious,
    });

    const promptBlock = buildPromptBlock({
      findings,
      evidence: bounded.evidence,
      errors: outcome.errors,
      digest,
      maxChars: MAX_PROMPT_BLOCK_CHARS,
    });

    tracer.lifecycle(state, tracer.elapsedMs);
    tracer.summary({
      state,
      stepCount: executionPlan.steps.length,
      succeeded: outcome.succeeded,
      failed: outcome.failed,
      skipped: outcome.skipped,
      errors: input.errors,
    });

    const result: PluginRunResult = {
      traceId: input.traceId,
      plan: input.publicPlan,
      state,
      findings,
      evidence: bounded.evidence,
      digest,
      ...(promptBlock ? { promptBlock } : {}),
      errors: input.errors,
      pendingApprovals: [],
      timings: { ...input.timings, totalMs: now() - input.startedAt },
    };
    return { result, events: [...tracer.snapshot()], discovery: toSnapshot(input.discovery) };
  }

  async function orchestrate(input: PluginOrchestrateInput): Promise<PluginOrchestrateResult> {
    const startedAt = now();
    const traceId = `plg_${crypto.randomUUID()}`;
    const planId = `plan_${crypto.randomUUID()}`;
    const tracer = new ExecutionTracer(
      traceId,
      (event) => {
        options.onEvent?.(event);
        // Per-run sink: lets one caller stream this run's progress without the
        // process-wide sink seeing events from other owners' runs.
        try {
          input.onEvent?.(event);
        } catch {
          // A misbehaving consumer must never break execution.
        }
      },
      now,
    );
    const errors: StructuredPluginError[] = [];
    const timings = { discoveryMs: 0, planningMs: 0, selectionMs: 0, executionMs: 0, verificationMs: 0 };

    const ownerError = assertOwner(input.owner);
    if (ownerError) {
      tracer.lifecycle('failed', 0, ownerError.message);
      return {
        result: emptyResult(traceId, planId, 'failed', [ownerError], now() - startedAt, timings),
        events: [...tracer.snapshot()],
      };
    }

    const runLimits = mergeLimits({ ...limits, ...(input.limits ?? {}) });
    const userMessage = typeof input.userMessage === 'string' ? input.userMessage.slice(0, 8_000) : '';
    const approvals: ApprovalGrant[] = sanitizeApprovalGrants(input.approvals);

    tracer.lifecycle('planning');
    const planStart = now();

    const runSignal = AbortSignal.timeout(runLimits.runTimeoutMs);
    const signal = input.signal
      ? AbortSignal.any([input.signal, runSignal])
      : runSignal;

    tracer.lifecycle('discovering');
    const discoverStart = now();
    const discovery = await discover(input.owner.ownerId, signal, tracer, input.pinnedProviders
      ? new Set(input.pinnedProviders)
      : undefined);
    timings.discoveryMs = now() - discoverStart;
    // Discovery errors originate in adapters; scrub before they can reach a
    // log, a trace event, or the model-facing result.
    errors.push(...discovery.errors.map(scrubStructuredError));

    const providers = registry.listProviders(adapterMap);
    const selectStart = now();
    tracer.lifecycle('selecting');
    const route = routeRequest({
      userMessage,
      ownerId: input.owner.ownerId,
      traceId,
      planId,
      views: discovery.views,
      connections: discovery.connections,
      providers,
      approvals,
      pinnedProviders: input.pinnedProviders,
      githubReview: input.githubReview,
      limits: runLimits,
      now,
    });
    timings.selectionMs = now() - selectStart;
    timings.planningMs = now() - planStart;

    tracer.selection(undefined, route.selectedLabels, route.considered);

    for (const step of route.awaitingApproval) {
      tracer.step({
        phase: 'awaiting-approval',
        stepId: step.id,
        providerId: step.providerId,
        toolName: step.toolName,
        label: step.label,
      });
      tracer.approval({
        stepId: step.id,
        providerId: step.providerId,
        toolName: step.toolName,
        label: step.label,
        riskClass: step.riskClass === 'read' ? 'write' : step.riskClass,
        capabilities: step.capabilities,
        summary: `${step.label} requires your approval before it can run.`,
      });
    }

    const publicPlan = {
      planId,
      traceId,
      needsClarification: route.plan.needsClarification,
      ...(route.plan.clarification ? { clarification: route.plan.clarification } : {}),
      steps: toPlanDtoSteps(route.plan.steps),
      stages: route.plan.stages,
      rejected: route.plan.rejected,
      createdAt: new Date(now()).toISOString(),
    };

    // A run that needs approval is suspended *before* anything executes: reads
    // are not performed either, so re-running after approval starts from a clean
    // plan instead of repeating side-effect-free calls the user never saw.
    // Inert run: nothing to execute. Return the plan so the caller can surface a
    // clarification, but with no prompt block and no findings.
    if (route.runnable.length === 0 || route.awaitingApproval.length > 0) {
      return suspendedResult({
        traceId,
        publicPlan,
        state: route.awaitingApproval.length > 0 ? 'awaiting-approval' : 'completed',
        digest:
          route.plan.clarification ??
          (route.awaitingApproval.length > 0
            ? `${route.awaitingApproval.length} operation(s) are waiting for your approval.`
            : 'No connected-provider action was required.'),
        errors,
        pendingApprovals: route.awaitingApproval.map((step) => ({
          stepId: step.id,
          providerId: step.providerId,
          toolName: step.toolName,
          label: step.label,
          riskClass: step.riskClass === 'read' ? 'write' : step.riskClass,
          capabilities: step.capabilities,
          summary: `${step.label} requires your approval before it can run.`,
        })),
        timings,
        startedAt,
        tracer,
        discovery,
      });
    }

    const executionPlan: ExecutionPlan = {
      ...route.plan,
      steps: route.runnable,
      stages: buildStages(route.runnable, route.plan.stages),
    };

    return executeAndVerify({
      traceId,
      planId,
      publicPlan,
      executionPlan,
      owner: input.owner,
      signal,
      runLimits,
      timings,
      errors,
      startedAt,
      tracer,
      discovery,
    });
  }

  /**
   * Validate and run one model-proposed tool call.
   *
   * The proposal is re-validated by `buildPlan` against this owner's freshly
   * discovered connections and tools, so a model can never name a connection it
   * does not own, a tool that was not discovered, or arguments that violate the
   * declared schema. No approvals exist on this path: a non-read tool is
   * suspended instead of executed.
   */
  async function invoke(input: PluginInvokeInput): Promise<PluginOrchestrateResult> {
    const startedAt = now();
    const traceId = `plg_${crypto.randomUUID()}`;
    const planId = `plan_${crypto.randomUUID()}`;
    const tracer = new ExecutionTracer(traceId, options.onEvent, now);
    const errors: StructuredPluginError[] = [];
    const timings = { discoveryMs: 0, planningMs: 0, selectionMs: 0, executionMs: 0, verificationMs: 0 };

    const ownerError = assertOwner(input.owner);
    if (ownerError) {
      tracer.lifecycle('failed', 0, ownerError.message);
      return {
        result: emptyResult(traceId, planId, 'failed', [ownerError], now() - startedAt, timings),
        events: [...tracer.snapshot()],
        discovery: { connectionCount: 0, views: [] },
      };
    }

    const runLimits = mergeLimits({ ...limits, ...(input.limits ?? {}) });
    const runSignal = AbortSignal.timeout(runLimits.runTimeoutMs);
    const signal = input.signal ? AbortSignal.any([input.signal, runSignal]) : runSignal;

    tracer.lifecycle('discovering');
    const discoverStart = now();
    const discovery = await discover(input.owner.ownerId, signal, tracer);
    timings.discoveryMs = now() - discoverStart;
    // Discovery errors originate in adapters; scrub before they can reach a
    // log, a trace event, or the model-facing result.
    errors.push(...discovery.errors.map(scrubStructuredError));

    tracer.lifecycle('selecting');
    const planStart = now();
    const proposal = input.proposal;
    const intent = analyzeIntent(
      typeof input.userMessage === 'string' ? input.userMessage.slice(0, 8_000) : '',
    );
    const proposed: ProposedPlan = {
      intent: intent.text,
      steps: [
        {
          id: 'step-1',
          providerId: proposal.providerId,
          connectionId: proposal.connectionId,
          toolName: proposal.toolName,
          args:
            proposal.args && typeof proposal.args === 'object' && !Array.isArray(proposal.args)
              ? proposal.args
              : {},
          dependsOn: [],
          rationale: 'model-tool-call',
        },
      ],
    };
    const built = buildPlan(
      {
        planId,
        traceId,
        intent,
        viewsByConnection: new Map(discovery.views.map((view) => [view.connectionId, view])),
        connections: discovery.connections,
        providers: registry.listProviders(adapterMap),
        // A model call can never carry a user grant.
        approvals: [],
        ownerId: input.owner.ownerId,
        maxSteps: 1,
        now,
      },
      proposed,
    );
    timings.selectionMs = now() - planStart;
    timings.planningMs = timings.selectionMs;
    tracer.selection(
      proposal.providerId,
      built.runnable.map((step) => `${step.providerId}.${step.toolName}`),
      1,
    );

    const publicPlan = {
      planId,
      traceId,
      needsClarification: built.plan.needsClarification,
      ...(built.plan.clarification ? { clarification: built.plan.clarification } : {}),
      steps: toPlanDtoSteps(built.plan.steps),
      stages: built.plan.stages,
      rejected: built.plan.rejected,
      createdAt: built.plan.createdAt,
    };

    if (built.runnable.length === 0 || built.awaitingApproval.length > 0) {
      const awaitingApproval = built.awaitingApproval.length > 0;
      return suspendedResult({
        traceId,
        publicPlan,
        state: awaitingApproval ? 'awaiting-approval' : 'failed',
        digest: awaitingApproval
          ? `${built.awaitingApproval.length} operation(s) are waiting for your approval.`
          : 'The requested tool call was rejected before anything ran.',
        errors,
        pendingApprovals: built.awaitingApproval.map((step) => ({
          stepId: step.id,
          providerId: step.providerId,
          toolName: step.toolName,
          label: step.label,
          riskClass: step.riskClass === 'read' ? 'write' : step.riskClass,
          capabilities: step.capabilities,
          summary: `${step.label} requires your approval before it can run.`,
        })),
        timings,
        startedAt,
        tracer,
        discovery,
      });
    }

    const executionPlan: ExecutionPlan = {
      ...built.plan,
      steps: built.runnable,
      stages: buildStages(built.runnable, built.plan.stages),
    };

    return executeAndVerify({
      traceId,
      planId,
      publicPlan,
      executionPlan,
      owner: input.owner,
      signal,
      runLimits,
      timings,
      errors,
      startedAt,
      tracer,
      discovery,
    });
  }

  function emptyResult(
    traceId: string,
    planId: string,
    state: PluginRunResult['state'],
    errors: StructuredPluginError[],
    totalMs: number,
    timings: Pick<
      PluginRunResult['timings'],
      'discoveryMs' | 'planningMs' | 'selectionMs' | 'executionMs' | 'verificationMs'
    >,
  ): PluginRunResult {
    return {
      traceId,
      plan: {
        planId,
        traceId,
        needsClarification: false,
        steps: [],
        stages: [],
        rejected: [],
        createdAt: new Date(now()).toISOString(),
      },
      state,
      findings: [],
      evidence: [],
      digest: '',
      errors,
      pendingApprovals: [],
      timings: { ...timings, totalMs },
    };
  }

  return {
    registry,
    gate,
    orchestrate,
    invoke,
    discover: discoverForOwner,
    providers(): readonly PluginProviderDto[] {
      return registry.listProviders(adapterMap);
    },
    async connections(input: {
      ownerId: string;
      signal?: AbortSignal;
    }): Promise<readonly PluginConnectionSummary[]> {
      if (!input?.ownerId) return [];
      let identities: readonly ServerConnectionIdentity[];
      try {
        identities = await listConnectionsImpl({
          ownerId: input.ownerId,
          adapters: adapterMap,
          signal: input.signal,
        });
      } catch {
        return [];
      }
      return summarizeConnections(
        identities.filter((identity) => identity.ownerId === input.ownerId),
        toConnectionDto,
      );
    },
    async shutdown(): Promise<void> {
      await Promise.all(
        [...adapterMap.values()].map(async (adapter) => {
          try {
            await adapter.dispose?.();
          } catch {
            // Idempotent shutdown: a failing adapter must not block the rest.
          }
        }),
      );
      registry.invalidateOwner('');
      for (const providerId of PROVIDER_IDS) registry.invalidateOwner(providerId);
    },
  };
}

/** Bound concurrent steps globally, preserving the plan's stage order. */
function buildStages(
  steps: readonly ExecutionPlanStep[],
  stages: readonly (readonly string[])[],
): readonly (readonly string[])[] {
  if (stages.length === 0) return steps.length > 0 ? [steps.map((step) => step.id)] : [];
  return stages;
}

function dedupeEvidence(evidence: readonly EvidenceReference[]): EvidenceReference[] {
  const seen = new Set<string>();
  const out: EvidenceReference[] = [];
  for (const item of evidence) {
    const key = `${item.providerId}\u0000${item.url ?? item.source}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...item, id: `E${out.length + 1}` });
  }
  return out;
}

function buildDigest(input: {
  plan: ExecutionPlan;
  outcome: Awaited<ReturnType<typeof executePlan>>;
  findings: number;
  duplicates: number;
  suspicious: number;
}): string {
  const { plan, outcome } = input;
  const providers = [...new Set(plan.steps.map((step) => step.providerId))].join(', ');
  const parts = [
    `${outcome.succeeded} of ${plan.steps.length} step(s) succeeded`,
    ...(outcome.failed > 0 ? [`${outcome.failed} failed`] : []),
    ...(outcome.skipped > 0 ? [`${outcome.skipped} skipped`] : []),
    `provider(s): ${providers || 'none'}`,
    `findings: ${input.findings}`,
  ];
  if (input.duplicates > 0) parts.push(`${input.duplicates} duplicate(s) merged`);
  if (input.suspicious > 0) {
    parts.push(
      `${input.suspicious} result(s) contained text resembling instructions and were treated strictly as data`,
    );
  }
  return parts.join('; ');
}
