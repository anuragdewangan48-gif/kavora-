import { randomUUID } from 'node:crypto';
import type { GitHubRepository } from '@/features/plugins/github-starter';
import { githubAccessFailure, githubReviewError, scopeGitHubTools } from './github-review';
import type { PluginToolActivity } from '@/lib/ai/engine';
import { isServerProvidersEnabled } from '@/lib/ai/rate-limit';
import {
  hasBearerAuthorization,
  requireVerifiedPluginUser,
} from '@/server/plugins/connections/auth';
import { PluginConnectionError } from '@/server/plugins/connections/errors';
import { getPluginConnectionService } from '@/server/plugins/connections/service';
import {
  PLUGIN_PROVIDER_IDS,
  type PluginProviderId,
  type PublicPluginConnection,
} from '@/server/plugins/connections';
import type { PluginProviderAdapter, ServerConnectionIdentity } from '@/server/plugins/contracts';
import {
  analyzeIntent,
  createPluginRuntime,
  toModelTools,
  type ModelTool,
} from '@/server/plugins/runtime';
import { bootstrapPluginAdapters } from '@/server/plugins/adapters/bootstrap';
import { listAdapters } from '@/server/plugins/registry/adapters';

/**
 * Owner-scoped connection reader shared by every first-party adapter.
 *
 * Discovery asks this once per turn instead of letting each adapter issue its
 * own `GET /rest/v1/kavora_plugin_connections`: five providers used to cost
 * five PostgREST round trips on the path before the model was asked. The read
 * selects no encrypted columns (`listConnections` omits both token columns),
 * is bounded to 16 rows and is covered by
 * `kavora_plugin_connections_owner_provider_uidx`.
 *
 * The five first-party OAuth providers are fully described by that read, so
 * their adapters are never asked to query independently. A provider outside that
 * set (MCP, or a future adapter with its own persistence) is still asked
 * directly, so adding one does not require touching this bridge.
 */
export function firstPartyAdapterReader(): (input: {
  readonly ownerId: string;
  readonly adapters: ReadonlyMap<string, PluginProviderAdapter>;
  readonly signal?: AbortSignal;
}) => Promise<readonly ServerConnectionIdentity[]> {
  return async (input) => {
    let rows: PublicPluginConnection[] = [];
    try {
      const result = await getPluginConnectionService().listConnections(input.ownerId, {
        signal: input.signal,
      });
      rows = result.connections;
    } catch {
      // A storage failure is not a chat failure: the turn simply runs without
      // plugin context, exactly as it did when an adapter swallowed its own
      // error.
      rows = [];
    }

    const identities: ServerConnectionIdentity[] = rows.map((row) => ({
      connectionId: row.id,
      providerId: row.provider,
      ownerId: input.ownerId,
      state:
        row.status === 'connected'
          ? 'connected'
          : row.status === 'expired'
            ? 'expired'
            : row.status === 'revoked'
              ? 'revoked'
              : row.status === 'disconnected'
                ? 'disconnected'
                : 'error',
      credentialHandle: row.id,
      // Read defensively: a custom store or an older projection may omit either
      // array, and a missing field must never fail the whole turn.
      grantedScopes: Array.isArray(row.scopes) ? [...row.scopes] : [],
      ...(row.account?.label ? { accountLabel: row.account.label } : {}),
      ...(row.expiresAt ? { expiresAt: row.expiresAt } : {}),
      createdAt: row.connectedAt,
    }));

    const storeBacked = new Set<string>(PLUGIN_PROVIDER_IDS);
    const uncovered = [...input.adapters.values()].filter(
      (adapter) => !storeBacked.has(adapter.providerId),
    );
    if (uncovered.length === 0) return identities;

    const settled = await Promise.all(
      uncovered.map(async (adapter) => {
        try {
          return await adapter.listConnections({ ownerId: input.ownerId, signal: input.signal });
        } catch {
          return [] as readonly ServerConnectionIdentity[];
        }
      }),
    );
    return [...identities, ...settled.flat()];
  };
}

/**
 * Progress callback the chat engine uses to stream intermediate tool states.
 * `start` is only sent for a call that will really run; `end` always follows it
 * exactly once.
 */
export type ChatPluginToolActivity = PluginToolActivity;

let runtime: ReturnType<typeof createPluginRuntime> | undefined;

function getRuntime(): ReturnType<typeof createPluginRuntime> {
  if (!runtime) {
    bootstrapPluginAdapters();
    runtime = createPluginRuntime({
      adapters: listAdapters(),
      // One owner-scoped read per turn instead of one per adapter.
      listConnections: firstPartyAdapterReader(),
    });
  }
  return runtime;
}

/** Human provider labels, shared with the model-tool projection's vocabulary. */
const PROVIDER_LABELS: Readonly<Partial<Record<PluginProviderId, string>>> = {
  github: 'GitHub',
  supabase: 'Supabase',
  linear: 'Linear',
  vercel: 'Vercel',
  figma: 'Figma',
};

/** A fixed, safe label ("GitHub · issues.list"); never a provider-supplied string. */
function providerLabel(providerId: PluginProviderId | string): string {
  return PROVIDER_LABELS[providerId as PluginProviderId] ?? 'Connected app';
}

/** "GitHub · list issues" — a fixed label a person can read while it runs. */
function toolActivityLabel(providerId: PluginProviderId | string, toolName: string): string {
  const action = toolName.trim().replace(/[._]+/g, ' ');
  return action ? `${providerLabel(providerId)} · ${action}` : providerLabel(providerId);
}

function safeFailureCode(error: unknown): string {
  if (error instanceof PluginConnectionError) return error.code;
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return 'REQUEST_ABORTED';
  }
  return 'INTERNAL_ERROR';
}

/** Longest model-supplied argument string accepted for one tool call. */
export const MAX_TOOL_ARGUMENT_CHARS = 16_000;

/** One read-only plugin tool the chat model may call this turn. */
export type ChatPluginTool = ModelTool;

export interface ChatPluginContext {
  /** True only after `requireVerifiedPluginUser` accepted the bearer token. */
  authenticated: boolean;
  /** Connections the verified owner has, in any state. */
  connectionCount: number;
  /** Connections in a usable state whose tools were discovered. */
  usableConnectionCount: number;
  /** Tools discovered across those connections, before the read-only filter. */
  discoveredToolCount: number;
  /** Verified, bounded findings from the deterministic pre-execution pass. */
  promptBlock: string | null;
  /** Tools to send to the model. Empty on a plugin-irrelevant turn. */
  tools: ChatPluginTool[];
  /** Fixed user-facing failure for mandatory repository reviews, never upstream text. */
  githubError?: string;
}

export interface ChatPluginToolCall {
  /** Model-visible function name from {@link ChatPluginTool.name}. */
  name: string;
  /** Raw JSON arguments string as the provider streamed it. */
  arguments: string;
}

export interface ChatPluginToolResult {
  ok: boolean;
  /** Untrusted provider data (already verified/bounded) or a safe sentence. */
  content: string;
  /** Fixed contract code when `ok` is false. */
  code?: string;
}

function failure(code: string, content: string): ChatPluginToolResult {
  return { ok: false, code, content };
}

function errorCodes(errors: readonly { code: string }[] | undefined): string[] {
  return [...new Set((errors ?? []).map((entry) => entry.code))].slice(0, 5);
}

/**
 * Resolve read-only plugin findings and the callable tool set for one
 * authenticated chat turn. Plugins are deliberately optional for ordinary/guest
 * chat: connection auth, persistence, encryption or upstream failures never make
 * the main chat route fail.
 *
 * `options.onToolActivity` receives the runtime's typed step events as fixed
 * start/end pairs, so the caller can stream them to the UI while discovery and
 * pre-execution run. Only safe labels and provider ids cross this boundary.
 */
export async function runChatPluginContext(
  request: Request,
  userMessage: string,
  signal?: AbortSignal,
  options: {
    onToolActivity?: (activity: ChatPluginToolActivity) => void;
    repository?: GitHubRepository;
  } = {},
): Promise<ChatPluginContext | null> {
  if (!isServerProvidersEnabled() || !hasBearerAuthorization(request)) {
    console.info('[plugins] chat context skipped', {
      authenticated: false,
      reason: isServerProvidersEnabled() ? 'no-bearer' : 'providers-disabled',
    });
    return null;
  }
  let authenticated = false;
  const { repository } = options;
  /**
   * The last step announced to the UI but not yet settled, keyed by step. The
   * sink only emits on a real transition; if the runtime throws between a start
   * and its end (an aborted turn, a failed discovery) the catch below settles
   * it, so the client never keeps a spinner up for work that stopped.
   */
  const openSteps = new Map<string, { name: string; provider: string; label: string }>();
  const settleOpenSteps = (state: 'failed' | 'skipped') => {
    for (const step of openSteps.values()) {
      options.onToolActivity?.({
        phase: 'end',
        ...step,
        state,
        ...(state === 'failed' && step.provider === 'github'
          ? { reason: githubAccessFailure() }
          : {}),
      });
    }
    openSteps.clear();
  };
  try {
    const user = await requireVerifiedPluginUser(request);
    authenticated = true;
    const { result, discovery } = await getRuntime().orchestrate({
      owner: { ownerId: user.id, requestId: randomUUID() },
      userMessage: userMessage.slice(0, 8_000),
      ...(repository ? { pinnedProviders: ['github'] as const, githubReview: repository } : {}),
      signal,
      onEvent: (event) => {
        if (event.type !== 'step') return;
        const name = `${event.providerId}.${event.toolName}`;
        const label = event.label?.trim() || name;
        const key = `${event.stepId}:${event.providerId}:${event.toolName}`;
        if (event.phase === 'started') {
          // A re-started step (a retry) keeps the first announcement: one start
          // frame per visible line, never two spinners for the same tool.
          if (openSteps.has(key)) return;
          openSteps.set(key, { name, provider: event.providerId, label });
          options.onToolActivity?.({ phase: 'start', name, provider: event.providerId, label });
          return;
        }
        if (event.phase === 'succeeded' || event.phase === 'failed' || event.phase === 'skipped') {
          if (!openSteps.delete(key)) return;
          options.onToolActivity?.({
            phase: 'end',
            name,
            provider: event.providerId,
            label,
            state: event.phase,
            ...(event.phase === 'failed' && event.providerId === 'github'
              ? { reason: githubAccessFailure(event.error?.code, event.error?.details) }
              : {}),
          });
        }
      },
    });
    const codes = errorCodes(result.errors);
    if (codes.length > 0) {
      // Structured error codes are fixed contract values; never log raw upstream
      // errors, user input, owner ids, access tokens, or provider response bodies.
      console.warn('[plugins] chat runtime reported provider errors', { codes });
    }
    // Discovery finished cleanly: anything still open ended without a terminal
    // event (a provider that reports starts only) is treated as completed.
    settleOpenSteps('skipped');
    const views = discovery?.views ?? [];
    const intent = analyzeIntent(userMessage.slice(0, 8_000));
    // An ordinary chat turn must stay inert: no tools array, no behaviour change.
    const relevant = intent.capabilities.length > 0 || intent.providerHints.length > 0;
    const tools = toModelTools(scopeGitHubTools(views, repository), {
      isPluginRelevant: Boolean(repository) || relevant,
    });
    // Constrain the model's schema as well as checking its arguments at
    // execution. These properties are fresh copies, not the cached registry.
    if (repository) {
      for (const { parameters } of tools) {
        parameters.properties.owner = { type: 'string', enum: [repository.owner] };
        parameters.properties.repo = { type: 'string', enum: [repository.repo] };
      }
    }
    const githubError = repository && githubReviewError(result, tools.length);
    const discoveredToolCount = views.reduce((total, view) => total + view.tools.length, 0);
    // Credential-free trace: counts and fixed codes only.
    console.info('[plugins] chat context', {
      authenticated,
      connections: discovery?.connectionCount ?? 0,
      usableConnections: views.length,
      discoveredTools: discoveredToolCount,
      tools: tools.length,
      promptBlock: Boolean(result.promptBlock),
    });
    return {
      authenticated,
      connectionCount: discovery?.connectionCount ?? 0,
      usableConnectionCount: views.length,
      discoveredToolCount,
      promptBlock: result.promptBlock ?? null,
      tools,
      ...(githubError ? { githubError } : {}),
    };
  } catch (error) {
    // Nothing is running any more: settle whatever was still announced before
    // the failure, so a broken discovery step cannot leave a spinner behind.
    settleOpenSteps('failed');
    // Keep provider, auth, persistence and credential details out of chat logs
    // while retaining a fixed, credential-free diagnostic for operations.
    console.warn('[plugins] chat context unavailable', {
      authenticated,
      code: safeFailureCode(error),
    });
    return null;
  }
}

/**
 * Execute one model-requested plugin tool call.
 *
 * The caller is re-verified, the function name is resolved from *fresh*
 * discovery for that owner (never from the request), and the resulting proposal
 * goes through `runtime.invoke`, which re-validates ownership, tool existence,
 * arguments, scopes and approval policy before anything runs. The result is
 * untrusted data for the model, or a safe sentence it can relay.
 */
export async function runChatPluginToolCall(
  request: Request,
  call: ChatPluginToolCall,
  signal?: AbortSignal,
  options: {
    onProgress?: (activity: ChatPluginToolActivity) => void;
    repository?: GitHubRepository;
  } = {},
): Promise<ChatPluginToolResult> {
  if (!isServerProvidersEnabled() || !hasBearerAuthorization(request)) {
    return failure('UNAUTHENTICATED', 'Connected plugin tools are unavailable for this turn.');
  }
  let authenticated = false;
  // Set once the call has been announced to the UI, so a later throw can still
  // settle the progress line instead of leaving it spinning forever.
  let announced: { name: string; provider: string; label: string } | null = null;
  try {
    const user = await requireVerifiedPluginUser(request);
    authenticated = true;
    const name = typeof call?.name === 'string' ? call.name : '';
    const rawArguments = typeof call?.arguments === 'string' ? call.arguments : '';
    if (!name || rawArguments.length > MAX_TOOL_ARGUMENT_CHARS) {
      return failure('INVALID_TOOL_ARGUMENTS', 'The model supplied invalid arguments for that plugin tool.');
    }
    let args: unknown;
    try {
      args = rawArguments.trim() ? JSON.parse(rawArguments) : {};
    } catch {
      return failure('INVALID_TOOL_ARGUMENTS', 'The model supplied invalid arguments for that plugin tool.');
    }
    if (typeof args !== 'object' || args === null || Array.isArray(args)) {
      return failure('INVALID_TOOL_ARGUMENTS', 'The model supplied invalid arguments for that plugin tool.');
    }

    const pluginRuntime = getRuntime();
    const discovery = await pluginRuntime.discover({ ownerId: user.id, signal });
    const { repository } = options;
    const views = scopeGitHubTools(discovery.views, repository);
    const tool = toModelTools(views).find((candidate) => candidate.name === name);
    if (!tool) {
      return failure('UNKNOWN_TOOL', 'That connected plugin tool is not available for this account.');
    }

    // Model-supplied arguments cannot redirect the review to a different repository.
    const parameters = args as Record<string, unknown>;
    if (
      repository &&
      (parameters.owner !== repository.owner || parameters.repo !== repository.repo)
    ) {
      return failure(
        'INVALID_TOOL_ARGUMENTS',
        'The requested repository does not match this review.',
      );
    }

    // Only now, with the owner re-verified and the tool resolved from fresh
    // discovery, is the call real enough to announce. The label is the same
    // fixed provider label the model-visible tool carries.
    announced = {
      name,
      provider: tool.providerId,
      label: toolActivityLabel(tool.providerId, tool.toolName),
    };
    options.onProgress?.({ phase: 'start', ...announced });

    const { result } = await pluginRuntime.invoke({
      owner: { ownerId: user.id, requestId: randomUUID() },
      proposal: {
        providerId: tool.providerId,
        connectionId: tool.connectionId,
        toolName: tool.toolName,
        args: parameters,
      },
      signal,
    });
    const codes = errorCodes(result.errors);
    console.info('[plugins] chat tool call', {
      authenticated: true,
      tool: `${tool.providerId}.${tool.toolName}`,
      state: result.state,
      findings: result.findings.length,
      evidence: result.evidence.length,
      ...(codes.length > 0 ? { codes } : {}),
    });

    const settle = (state: 'succeeded' | 'failed' | 'skipped', code?: string) =>
      options.onProgress?.({
        phase: 'end',
        ...announced!,
        state,
        ...(state === 'failed' && tool.providerId === 'github'
          ? { reason: githubAccessFailure(code, result.errors[0]?.details) }
          : {}),
      });

    if (result.state === 'awaiting-approval' || result.pendingApprovals.length > 0) {
      settle('skipped');
      return failure('APPROVAL_REQUIRED', 'That plugin tool needs your approval before it can run.');
    }
    if (result.state === 'cancelled') {
      settle('skipped');
      return failure('CANCELLED', 'The connected plugin tool call was cancelled.');
    }
    if (result.state === 'failed' || result.state === 'partially-completed') {
      const code = codes[0] ?? result.plan?.rejected[0]?.code ?? 'TOOL_EXECUTION_FAILED';
      settle('failed', code);
      return failure(code, `The connected plugin tool could not complete this request (${code}).`);
    }
    settle('succeeded');
    return {
      ok: true,
      content: result.promptBlock ?? 'The plugin tool ran but returned no usable data.',
    };
  } catch (error) {
    const code = safeFailureCode(error);
    console.warn('[plugins] chat tool call unavailable', { authenticated, code });
    if (announced)
      options.onProgress?.({
        phase: 'end',
        ...announced,
        state: 'failed',
        ...(announced.provider === 'github' ? { reason: githubAccessFailure(code) } : {}),
      });
    return failure(code, 'Connected plugin tools are unavailable for this turn.');
  }
}
