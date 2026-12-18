/**
 * Provider completer for Deep Research.
 *
 * Deep Research needs non-streaming JSON-ish completions with live deltas that
 * can be forwarded to the client. Rather than duplicate the provider plumbing,
 * this reuses Kavora's streaming provider client (`streamProvider` for BYOK /
 * server-env connections and the keyless built-in lane via
 * `streamBuiltInFreeProvider`) and folds the chunks into a single string.
 *
 * Lane resolution order:
 *   1. Configured deep-research synthesis model
 *      (`KAVORA_DEEP_RESEARCH_PROVIDER` / `KAVORA_DEEP_RESEARCH_MODEL` plus the
 *      provider's server API key).
 *   2. The user's actual chat model/provider, passed as `providerConfig` by the
 *      client (or as `x-kavora-*` headers), including its BYOK key.
 *   3. The keyless built-in live model (outside unit tests, unless explicitly enabled).
 *
 * When a lane fails before emitting any content, the next lane is tried. A
 * failure after partial content is surfaced so the engine can report an honest
 * synthesis error instead of presenting incomplete markdown as a brief.
 */
import {
  ProviderHttpError,
  isApiKey,
  isBuiltInLiveEnabled,
  isModel,
  isProvider,
  providers,
  streamBuiltInFreeProvider,
  streamProvider,
  type Connection,
  type Provider,
} from '@/lib/ai/provider-client';
import { isServerProvidersEnabled } from '@/lib/ai/rate-limit';
import { getPinnedModel, type ModelDefinition } from '@/lib/models';
import type { DeepResearchComplete, DeepResearchMessage } from './deep-research-engine';

const MAX_COMPLETION_CHARACTERS = 24_000;

export type SynthesisFailureKind =
  | 'invalid_provider'
  | 'invalid_model'
  | 'missing_api_key'
  | 'authentication'
  | 'timeout'
  | 'empty_response'
  | 'network_error'
  | 'provider_unavailable';

/** A classified synthesis failure. Messages never contain secrets. */
export class DeepResearchSynthesisError extends Error {
  readonly kind: SynthesisFailureKind;
  readonly provider?: string;
  readonly model?: string;
  readonly status?: number;

  constructor(
    kind: SynthesisFailureKind,
    message: string,
    details: { provider?: string; model?: string; status?: number } = {},
  ) {
    super(message);
    this.name = 'DeepResearchSynthesisError';
    this.kind = kind;
    this.provider = details.provider;
    this.model = details.model;
    this.status = details.status;
  }
}

export interface DeepResearchProviderConfig {
  provider?: string;
  apiKey?: string;
  upstreamModel?: string;
}

/** Observable synthesis outcome the engine needs in order to be honest. */
export interface SynthesisMeta {
  /** Lane label that produced the text, e.g. `chat provider (openai/gpt-4.1-mini)`. */
  lane: string;
  /** True when the provider stopped because it hit the output cap. */
  truncated: boolean;
}

export interface DeepResearchCompleterOptions {
  fetchImpl?: typeof fetch;
  /** Test hook: resolve the lane from raw env instead of process.env. */
  env?: Record<string, string | undefined>;
  /** The user's actual chat model/provider, as sent with the chat request body. */
  providerConfig?: DeepResearchProviderConfig;
  /** Validated picker selection. Explicit models disable every other lane. */
  modelId?: string;
  pinSelectedModel?: boolean;
  /** Test hook: receives sanitized diagnostic lines (no credentials). */
  logger?: (message: string) => void;
}

type Env = Record<string, string | undefined>;

export interface SynthesisLane {
  id: 'configured-deep-research' | 'chat-provider' | 'built-in-live';
  label: string;
  provider?: Provider;
  model: string;
  apiKey?: string;
  envVar?: string;
  /**
   * Explicit validation failure for this lane (invalid provider/model or
   * missing key). When present, `runLane` throws it immediately without
   * touching the network, so an invalid configuration is rejected instead
   * of being silently replaced with an unrelated model. The completer
   * still falls through to the next lane because nothing was emitted.
   */
  failure?: DeepResearchSynthesisError;
}

function readEnv(deps: DeepResearchCompleterOptions): Env {
  return deps.env ?? process.env;
}

function envPresent(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

function logLine(deps: DeepResearchCompleterOptions, message: string): void {
  const logger = deps.logger ?? ((line: string) => console.warn(line));
  logger(`[deep-research] ${message}`);
}

function configuredDeepResearchLane(
  env: Env,
  deps: DeepResearchCompleterOptions,
): SynthesisLane | null {
  if (!isServerProvidersEnabled(env)) return null;
  const configuredProvider = envPresent(env, 'KAVORA_DEEP_RESEARCH_PROVIDER');
  const configuredModel = envPresent(env, 'KAVORA_DEEP_RESEARCH_MODEL');
  if (!configuredProvider && !configuredModel) return null;

  // Reject an explicitly configured provider that is not a known provider.
  // Never fall through to an unrelated provider: that would silently run a
  // different model than the operator configured.
  let provider: Provider | undefined;
  if (configuredProvider) {
    if (!isProvider(configuredProvider)) {
      logLine(deps, 'configured deep-research lane rejected: invalid provider.');
      return {
        id: 'configured-deep-research',
        label: 'configured deep-research model (invalid provider)',
        model: 'invalid',
        failure: new DeepResearchSynthesisError(
          'invalid_provider',
          'Configured deep-research provider is invalid.',
        ),
      };
    }
    provider = configuredProvider;
  }

  // Reject a malformed configured model instead of substituting the
  // provider default. A substituted model would produce a brief from a
  // different model than the one the operator asked for.
  if (configuredModel && !isModel(configuredModel)) {
    logLine(
      deps,
      `configured deep-research lane rejected: invalid model${provider ? ` for ${provider}` : ''}.`,
    );
    return {
      id: 'configured-deep-research',
      label: provider
        ? `configured deep-research model (${provider}/invalid model)`
        : 'configured deep-research model (invalid model)',
      ...(provider ? { provider } : {}),
      model: 'invalid',
      ...(provider ? { envVar: providers[provider].env } : {}),
      failure: new DeepResearchSynthesisError(
        'invalid_model',
        'Configured deep-research model is invalid.',
        provider ? { provider } : {},
      ),
    };
  }

  if (!provider) {
    // A model override without a provider uses the configured primary provider,
    // or the first provider that actually has a server key.
    const primary = envPresent(env, 'KAVORA_PRIMARY_PROVIDER');
    if (primary && !isProvider(primary)) {
      logLine(deps, 'configured deep-research lane: invalid primary provider ignored for inference.');
    }
    if (isProvider(primary) && envPresent(env, providers[primary].env)) {
      provider = primary;
    } else {
      provider = (Object.keys(providers) as Provider[]).find((name) =>
        Boolean(envPresent(env, providers[name].env)),
      );
    }
  }
  if (!provider) {
    logLine(deps, 'configured deep-research lane has no usable provider API key environment variable.');
    return {
      id: 'configured-deep-research',
      label: 'configured deep-research model (missing provider key)',
      model: configuredModel ?? 'unknown',
      failure: new DeepResearchSynthesisError(
        'missing_api_key',
        'Configured deep-research provider key is missing.',
      ),
    };
  }

  const envVar = providers[provider].env;
  const apiKey = envPresent(env, envVar);
  const fallbackModel = providers[provider].models[0]!;
  const model = configuredModel ?? fallbackModel;
  if (!isApiKey(apiKey)) {
    logLine(deps, `configured deep-research lane ${provider} is missing ${envVar}.`);
    return {
      id: 'configured-deep-research',
      label: `configured deep-research model (${provider})`,
      provider,
      model,
      envVar,
      failure: new DeepResearchSynthesisError(
        'missing_api_key',
        `Configured deep-research provider key is missing (${envVar}).`,
        { provider, model },
      ),
    };
  }
  return {
    id: 'configured-deep-research',
    label: `configured deep-research model (${provider})`,
    provider,
    model,
    apiKey,
    envVar,
  };
}

function chatProviderLane(
  headers: Headers,
  env: Env,
  deps: DeepResearchCompleterOptions,
): SynthesisLane | null {
  const config = deps.providerConfig;
  const rawProviderValue = config?.provider ?? headers.get('x-kavora-provider') ?? undefined;
  const rawProvider = typeof rawProviderValue === 'string' ? rawProviderValue.trim() : undefined;
  // No provider supplied at all: there is no chat lane (the built-in lane
  // may still apply). An explicitly supplied but unknown provider is
  // rejected instead of silently falling back to a default model.
  if (rawProviderValue === undefined) return null;
  if (!isProvider(rawProvider)) {
    logLine(deps, 'chat provider lane rejected: invalid provider.');
    return {
      id: 'chat-provider',
      label: 'chat provider (invalid provider)',
      model: 'invalid',
      failure: new DeepResearchSynthesisError('invalid_provider', 'Chat provider is invalid.'),
    };
  }
  const provider = rawProvider;
  const rawModelValue = config?.upstreamModel ?? headers.get('x-kavora-model') ?? undefined;
  const rawModel = typeof rawModelValue === 'string' ? rawModelValue.trim() : undefined;
  // An absent model means "provider default". A present but malformed
  // model is rejected; it is never replaced with the provider default.
  if (rawModelValue !== undefined && !isModel(rawModel)) {
    logLine(deps, `chat provider lane rejected: invalid model for ${provider}.`);
    return {
      id: 'chat-provider',
      label: `chat provider (${provider}/invalid model)`,
      provider,
      model: 'invalid',
      envVar: providers[provider].env,
      failure: new DeepResearchSynthesisError('invalid_model', 'Chat provider model is invalid.', {
        provider,
      }),
    };
  }
  const model = rawModel ? rawModel : providers[provider].models[0]!;
  const rawKey = config?.apiKey ?? headers.get('x-kavora-api-key') ?? undefined;
  const envVar = providers[provider].env;
  const serverKey = isServerProvidersEnabled(env) ? envPresent(env, envVar) : undefined;
  const apiKey = isApiKey(rawKey) ? rawKey : serverKey;
  if (!apiKey) {
    logLine(deps, `chat provider lane ${provider} is missing ${envVar}.`);
    return {
      id: 'chat-provider',
      label: `chat provider (${provider})`,
      provider,
      model,
      envVar,
      failure: new DeepResearchSynthesisError(
        'missing_api_key',
        `Chat provider key is missing (${envVar}).`,
        { provider, model },
      ),
    };
  }
  return {
    id: 'chat-provider',
    label: `chat provider (${provider})`,
    provider,
    model,
    apiKey,
    envVar,
  };
}

function pinnedChatProviderLane(
  headers: Headers,
  env: Env,
  deps: DeepResearchCompleterOptions,
  selected: ModelDefinition,
): SynthesisLane {
  const provider: Provider = selected.provider === 'google' ? 'gemini' : selected.provider;
  const model = selected.apiModelId;
  const envVar = providers[provider].env;
  const base = {
    id: 'chat-provider' as const,
    label: `selected chat model (${selected.label})`,
    provider,
    model,
    envVar,
  };
  const config = deps.providerConfig;
  const configuredProvider = config?.provider ?? headers.get('x-kavora-provider') ?? undefined;
  if (configuredProvider && configuredProvider !== provider) {
    return {
      ...base,
      failure: new DeepResearchSynthesisError(
        'invalid_provider',
        `${selected.label} must use ${providers[provider].name}; no fallback model was used.`,
        { provider, model },
      ),
    };
  }
  const configuredModel = config?.upstreamModel ?? headers.get('x-kavora-model') ?? undefined;
  if (configuredModel && configuredModel !== model) {
    return {
      ...base,
      failure: new DeepResearchSynthesisError(
        'invalid_model',
        `${selected.label} must use ${model}; no fallback model was used.`,
        { provider, model },
      ),
    };
  }
  const rawKey = config?.apiKey ?? headers.get('x-kavora-api-key') ?? undefined;
  if (rawKey !== undefined && !isApiKey(rawKey)) {
    return {
      ...base,
      failure: new DeepResearchSynthesisError(
        'missing_api_key',
        `The supplied ${providers[provider].name} key is invalid; no fallback model was used.`,
        { provider, model },
      ),
    };
  }
  const serverKey = isServerProvidersEnabled(env) ? envPresent(env, envVar) : undefined;
  const apiKey = rawKey ?? serverKey;
  if (!apiKey) {
    return {
      ...base,
      failure: new DeepResearchSynthesisError(
        'missing_api_key',
        `${selected.label} is unavailable through ${providers[provider].name}. Configure its provider key and try again; no fallback model was used.`,
        { provider, model },
      ),
    };
  }
  return { ...base, apiKey };
}

export function resolveSynthesisLanes(
  headers: Headers,
  deps: DeepResearchCompleterOptions = {},
): SynthesisLane[] {
  const env = readEnv(deps);
  const pinnedModel = deps.modelId
    ? getPinnedModel({ modelId: deps.modelId, pinSelectedModel: deps.pinSelectedModel })
    : undefined;
  if (pinnedModel) return [pinnedChatProviderLane(headers, env, deps, pinnedModel)];

  const lanes: SynthesisLane[] = [];
  const add = (lane: SynthesisLane | null) => {
    if (!lane) return;
    if (
      !lane.failure && lanes.some(
        (existing) =>
          !existing.failure &&
          existing.provider === lane.provider &&
          existing.model === lane.model &&
          existing.apiKey === lane.apiKey,
      )
    ) {
      return;
    }
    lanes.push(lane);
  };

  add(configuredDeepResearchLane(env, deps));
  add(chatProviderLane(headers, env, deps));
  if (isBuiltInLiveEnabled(headers)) {
    add({
      id: 'built-in-live',
      label: 'built-in live model',
      model: 'built-in',
    });
  }
  return lanes;
}

/** Map any provider failure onto an explicit, loggable failure class. */
export function classifySynthesisFailure(
  error: unknown,
  lane?: Pick<SynthesisLane, 'provider' | 'model'>,
): DeepResearchSynthesisError {
  if (error instanceof DeepResearchSynthesisError) return error;
  const details = lane ? { provider: lane.provider, model: lane.model } : {};
  if (error instanceof ProviderHttpError) {
    const status = error.status;
    const kind: SynthesisFailureKind =
      status === 401 || status === 403
        ? 'authentication'
        : status === 400 || status === 404 || status === 422
          ? 'invalid_model'
          : status === 408 || status === 504
            ? 'timeout'
            : 'provider_unavailable';
    return new DeepResearchSynthesisError(kind, `Provider request failed (HTTP ${status}).`, { ...details, status });
  }
  const name = typeof error === 'object' && error !== null ? (error as { name?: unknown }).name : '';
  if (name === 'TimeoutError') {
    return new DeepResearchSynthesisError('timeout', 'Provider timed out.', details);
  }
  if (error instanceof TypeError) {
    return new DeepResearchSynthesisError('network_error', 'Provider network request failed.', details);
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/no text|empty response|returned no/i.test(message)) {
    return new DeepResearchSynthesisError('empty_response', 'Provider returned an empty response.', details);
  }
  return new DeepResearchSynthesisError('provider_unavailable', 'Provider did not complete.', details);
}

async function runLane(
  lane: SynthesisLane,
  messages: DeepResearchMessage[],
  options: {
    maxTokens: number;
    temperature?: number;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
    onDelta?: (chunk: string) => void;
    onFinish?: (reason: 'length' | 'stop' | 'other') => void;
  },
  markProduced: () => void,
): Promise<string> {
  if (lane.failure) throw lane.failure;
  if (lane.id !== 'built-in-live' && (!lane.provider || !lane.apiKey)) {
    throw new DeepResearchSynthesisError('missing_api_key', 'Provider key is missing.');
  }
  let text = '';
  let charLimitNotified = false;
  const append = (chunk: string) => {
    if (text.length >= MAX_COMPLETION_CHARACTERS) {
      if (!charLimitNotified) {
        charLimitNotified = true;
        options.onFinish?.('length');
      }
      return;
    }
    text += chunk;
    if (chunk.length > 0) markProduced();
    options.onDelta?.(chunk);
  };

  if (lane.provider && lane.apiKey) {
    const connection: Connection = { provider: lane.provider, model: lane.model, apiKey: lane.apiKey };
    for await (const chunk of streamProvider(
      connection,
      messages as Parameters<typeof streamProvider>[1],
      options.signal,
      {
        maxOutputTokens: options.maxTokens,
        ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.onFinish ? { onFinish: options.onFinish } : {}),
      },
    )) {
      append(chunk);
      if (options.signal?.aborted) break;
    }
    return text;
  }

  // Keyless built-in lane: no system field, so fold it into the first user turn.
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const turns: DeepResearchMessage[] = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({ role: m.role, content: m.content }));
  if (system && turns.length > 0) {
    turns[0] = { role: 'user', content: `${system}\n\n${turns[0]!.content}` };
  }
  for await (const chunk of streamBuiltInFreeProvider(turns, '', options.signal, {
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.onFinish ? { onFinish: options.onFinish } : {}),
  })) {
    append(chunk);
    if (options.signal?.aborted) break;
  }
  return text;
}

/**
 * Build the completer for one request, or null when no model lane is available.
 * The returned completer walks the resolved lanes in priority order and only
 * falls through when a provider fails before producing any content.
 *
 * `onSynthesisMeta` receives the lane and whether the provider hit its output
 * cap, so the engine can report a truncated or interrupted brief honestly
 * instead of presenting it as a finished report.
 */
export function createDeepResearchCompleter(
  headers: Headers,
  deps: DeepResearchCompleterOptions = {},
  onSynthesisMeta?: (meta: SynthesisMeta) => void,
): DeepResearchComplete | null {
  const lanes = resolveSynthesisLanes(headers, deps);
  if (lanes.length === 0) {
    logLine(
      deps,
      'no synthesis model configured. Provide providerConfig/x-kavora-* headers, or set KAVORA_DEEP_RESEARCH_PROVIDER plus its provider API key (OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY, GROQ_API_KEY, or OPENROUTER_API_KEY).',
    );
    return null;
  }

  return async (messages, options) => {
    let lastFailure: DeepResearchSynthesisError | null = null;
    for (const lane of lanes) {
      if (options.signal?.aborted) {
        throw options.signal.reason ?? new DOMException('Aborted', 'AbortError');
      }
      let produced = false;
      let truncated = false;
      try {
        const text = await runLane(
          lane,
          messages,
          {
            maxTokens: options.maxTokens,
            temperature: options.temperature,
            signal: options.signal,
            ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
            onDelta: options.onDelta,
            onFinish: (reason) => {
              if (reason === 'length') truncated = true;
            },
          },
          () => {
            produced = true;
          },
        );
        if (options.signal?.aborted) {
          throw options.signal.reason ?? new DOMException('Aborted', 'AbortError');
        }
        if (!text.trim()) {
          throw new DeepResearchSynthesisError(
            'empty_response',
            'Provider returned an empty response.',
            { provider: lane.provider, model: lane.model },
          );
        }
        onSynthesisMeta?.({ lane: lane.label, truncated });
        return text;
      } catch (error) {
        if (options.signal?.aborted) {
          throw options.signal.reason ?? new DOMException('Aborted', 'AbortError');
        }
        const failure = classifySynthesisFailure(error, lane);
        lastFailure = failure;
        const envNote = failure.kind === 'missing_api_key' && lane.envVar ? ` (${lane.envVar})` : '';
        logLine(
          deps,
          `${lane.label} synthesis failed: ${failure.kind}${envNote}; ${produced ? 'partial stream discarded as unsuccessful' : 'trying next lane'}.`,
        );
        // Partial text has already reached the client; retrying another lane would
        // interleave two briefs, so surface the failure honestly instead.
        if (produced) {
          onSynthesisMeta?.({ lane: lane.label, truncated });
          throw failure;
        }
      }
    }
    throw (
      lastFailure ??
      new DeepResearchSynthesisError('provider_unavailable', 'No synthesis provider completed.')
    );
  };
}
