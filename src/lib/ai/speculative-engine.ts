import { KAVORA_LONGFORM_WRITING_RULES, KAVORA_SYSTEM_PROMPT } from '@/config/persona';
import { detectAnswerDepth } from '@/lib/ai/longform-intent';
import {
  analyzePrompt,
  describeRoute,
  predictDraftCore,
  routePrompt,
  semanticHash,
  semanticSimilarity,
  SIMILARITY_THRESHOLD,
  streamWithFailover,
  TTFT_FAILOVER_MS,
  type ComplexityLevel,
  type IntentCategory,
  type LaneSwitchInfo,
  type ModelTier,
  type PromptAnalysis,
  type PromptModality,
  type RouteDecision,
  type RouterMessage,
} from '@/lib/ai/model-router';
import {
  providers,
  streamProvider,
  type Connection,
  type Provider,
} from '@/lib/ai/provider-client';
import { createRateLimiter, rateLimitPolicy } from '@/lib/ai/rate-limit';
import { MODEL_IDS, type ChatMessage, type ModelId, type ValidationIssue } from '@/lib/ai/types';
import {
  isExplicitCatalogModelId,
  normalizeModelSelectionId,
} from '@/lib/models';
import type { ResponseStylePreference } from '@/lib/ai/validation';
import { estimateTokens } from '@/lib/token-estimator';
import { queryFromUserContent, runWebSearch } from '@/server/search/web-search';
import { queryKnowledgeIndex } from '@/server/tools/tool-registry';
import { ragStore, type RankedChunk } from '@/server/rag/hybrid-retriever';
import type { WebSource } from '@/types/web-search';

// ============================================================================
// "Pre-Crime" speculative execution engine (server side)
//
// While the user is still typing, the browser hook (`useSpeculativeInput`)
// posts the paused draft here. The engine:
//   1. predicts the stable intent of the draft (trailing half-typed words are
//      dropped) and classifies it with the multi-model router;
//   2. pre-warms the failover provider connection;
//   3. pre-fetches memory/RAG context, knowledge-index hits and (when Web
//      Search is on) search snippets, so the real turn starts warm;
//   4. generates the first response chunk from the routed primary lane with the
//      router's TTFT failover, then stops the upstream stream;
//   5. caches that chunk in an ephemeral, owner-scoped LRU keyed by the
//      semantic hash of the draft.
//
// When the user presses Enter, `findSpeculationMatch` compares the submitted
// prompt with the cached draft (similarity >= 0.88) and the route streams the
// cached chunk immediately, before any model call.
//
// Security model: entries are scoped to the owner cookie (falling back to the
// client IP), never store credentials, expire after 90s, and are bounded to
// 256 entries per process. Serverless instances keep private caches, so a hit
// is an optimization, never a correctness requirement.
// ============================================================================

/** Budget for the whole speculative pipeline; the route answers by then. */
export const SPECULATION_DEADLINE_MS = 6_000;
/** Leading response text kept per entry. */
export const SPECULATION_FIRST_CHUNK_MAX_CHARS = 320;
/** Output cap for the speculative generation (we only want the head). */
export const SPECULATION_FIRST_CHUNK_MAX_TOKENS = 64;
/** How long a commit waits for an in-flight prefetch before answering "miss". */
export const SPECULATION_COMMIT_WAIT_MS = 1_200;
/** Ephemeral LRU bounds. */
export const SPECULATION_CACHE_MAX_ENTRIES = 256;
export const SPECULATION_CACHE_TTL_MS = 90_000;
/** Request bounds. */
export const SPECULATE_MAX_DRAFT_CHARS = 4_000;
export const SPECULATE_MAX_PROMPT_CHARS = 32_000;
export const SPECULATE_MAX_HISTORY_MESSAGES = 6;
export const SPECULATE_MAX_HISTORY_CHARS = 4_000;
export const SPECULATE_MAX_BODY_BYTES = 64_000;
/** Speculation is cheap but chatty: one burst per pause, capped per minute. */
export const SPECULATION_RATE_LIMIT = 30;
export const SPECULATION_RATE_WINDOW_MS = 60_000;
/** Connection warm-up budget (TLS + auth round trip). */
export const PREWARM_TIMEOUT_MS = 1_500;
/** Knowledge-index relevance needed to count as a hit (mirrors the engine). */
const KNOWLEDGE_HIT_SCORE = 24;

export const speculationRateLimiter = createRateLimiter({
  prefix: 'speculate',
  limit: SPECULATION_RATE_LIMIT,
  windowMs: SPECULATION_RATE_WINDOW_MS,
  ...rateLimitPolicy(),
});

export interface SpeculationContext {
  modelId: ModelId;
  /** Derived from modelId during validation, never accepted from the client. */
  pinSelectedModel?: boolean;
  extendedThinking: boolean;
  webSearch: boolean;
  /** Deep Research uses a different endpoint and must never join chat drafts. */
  deepResearch?: boolean;
  responseStyle?: ResponseStylePreference;
  threadId?: string;
  /** Bounded recent turns, used for follow-up intent only. */
  history: ChatMessage[];
}

export interface SpeculationProviderConfig {
  provider: Provider;
  apiKey?: string;
  upstreamModel?: string;
}

/** Exact generation identity for cache joins/matches. Never contains an API key. */
export function speculationContextKey(
  context: SpeculationContext,
  providerConfig?: SpeculationProviderConfig,
): string {
  return JSON.stringify({
    modelId: context.modelId,
    pinSelectedModel:
      context.pinSelectedModel ?? isExplicitCatalogModelId(context.modelId),
    extendedThinking: context.extendedThinking,
    webSearch: context.webSearch,
    deepResearch: context.deepResearch === true,
    responseStyle: context.responseStyle ?? null,
    threadId: context.threadId ?? null,
    history: context.history.map((message) => [message.role, message.content]),
    provider: providerConfig?.provider ?? null,
    upstreamModel: providerConfig?.upstreamModel ?? null,
    credentialScope: providerConfig?.apiKey ? 'byok' : 'server',
  });
}

function entryGenerationKey(entry: SpeculativeEntry): string {
  return entry.generationKey ?? speculationContextKey(entry.context);
}

export type SpeculationRequest =
  | {
      action: 'prefetch';
      draft: string;
      context: SpeculationContext;
      providerConfig?: SpeculationProviderConfig;
    }
  | {
      action: 'commit';
      prompt: string;
      speculationId?: string;
      /** Required to match the generation context; omitted means default automatic. */
      context: SpeculationContext;
      providerConfig?: SpeculationProviderConfig;
    };

export type SpeculationValidation =
  { ok: true; data: SpeculationRequest } | { ok: false; errors: ValidationIssue[] };

export type SpeculativeEntryStatus = 'in-flight' | 'ready' | 'failed' | 'skipped';

export interface SerializableLaneSwitch {
  provider: Provider;
  model: string;
  index: number;
  reason: LaneSwitchInfo['reason'];
  ttftMs?: number;
  error?: string;
}

export interface SpeculativeEntry {
  id: string;
  /** Owner (or client) scope: entries are only visible to the same scope. */
  scope: string;
  semanticHash: string;
  /** The draft exactly as it was typed. */
  draft: string;
  /** The predicted stable core (trailing function words removed). */
  core: string;
  createdAt: number;
  expiresAt: number;
  status: SpeculativeEntryStatus;
  context: SpeculationContext;
  /** Internal cache identity; includes no credential material. */
  generationKey?: string;
  analysis: PromptAnalysis;
  route: ReturnType<typeof describeRoute>;
  prefetch: {
    ragChunks: number;
    knowledgeHits: number;
    webSources: number;
    prewarmed: string[];
  };
  firstChunk: string;
  ttftMs?: number;
  laneSwitches: SerializableLaneSwitch[];
  error?: string;
  /** Set while the pipeline is running; used to join concurrent commits. */
  promise?: Promise<SpeculativeEntry>;
}

export interface SpeculationSummary {
  status: SpeculativeEntryStatus | 'in-flight-timeout';
  speculationId: string;
  semanticHash: string;
  intent: IntentCategory;
  modality: PromptModality;
  complexity: ComplexityLevel;
  tier: ModelTier;
  route: ReturnType<typeof describeRoute>;
  prefetch: SpeculativeEntry['prefetch'];
  firstChunk?: string;
  ttftMs?: number;
  laneSwitches: SerializableLaneSwitch[];
  createdAt: number;
  expiresAt: number;
  ageMs: number;
  similarityThreshold: number;
  error?: string;
}

// ----------------------------------------------------------------------------
// Request validation
// ----------------------------------------------------------------------------

const RESPONSE_STYLES: readonly ResponseStylePreference[] = ['concise', 'balanced', 'detailed'];
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasControlCharacters(value: string): boolean {
  return /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value);
}

function parseContext(raw: unknown, errors: ValidationIssue[]): SpeculationContext {
  const context: SpeculationContext = {
    modelId: 'kavora',
    pinSelectedModel: false,
    extendedThinking: false,
    webSearch: false,
    history: [],
  };
  if (raw === undefined) return context;
  if (!isRecord(raw)) {
    errors.push({ path: 'context', code: 'invalid_type', message: 'Context must be an object.' });
    return context;
  }
  if (raw.modelId !== undefined) {
    const normalized =
      typeof raw.modelId === 'string'
        ? normalizeModelSelectionId(raw.modelId)
        : undefined;
    if (!normalized || !MODEL_IDS.includes(normalized as ModelId)) {
      errors.push({
        path: 'context.modelId',
        code: 'invalid_model',
        message: `modelId must be one of: ${MODEL_IDS.join(', ')} (or pro/light).`,
      });
    } else context.modelId = normalized as ModelId;
  }
  if (raw.extendedThinking !== undefined) {
    if (typeof raw.extendedThinking !== 'boolean') {
      errors.push({
        path: 'context.extendedThinking',
        code: 'invalid_type',
        message: 'Must be a boolean.',
      });
    } else context.extendedThinking = raw.extendedThinking;
  }
  if (raw.webSearch !== undefined) {
    if (typeof raw.webSearch !== 'boolean') {
      errors.push({
        path: 'context.webSearch',
        code: 'invalid_type',
        message: 'Must be a boolean.',
      });
    } else context.webSearch = raw.webSearch;
  }
  if (raw.deepResearch !== undefined) {
    if (typeof raw.deepResearch !== 'boolean') {
      errors.push({
        path: 'context.deepResearch',
        code: 'invalid_type',
        message: 'Must be a boolean.',
      });
    } else context.deepResearch = raw.deepResearch;
  }
  if (raw.responseStyle !== undefined) {
    if (
      typeof raw.responseStyle !== 'string' ||
      !RESPONSE_STYLES.includes(raw.responseStyle as ResponseStylePreference)
    ) {
      errors.push({
        path: 'context.responseStyle',
        code: 'invalid_response_style',
        message: 'responseStyle must be one of: concise, balanced, detailed.',
      });
    } else context.responseStyle = raw.responseStyle as ResponseStylePreference;
  }
  if (raw.threadId !== undefined) {
    if (typeof raw.threadId !== 'string' || !ID_PATTERN.test(raw.threadId)) {
      errors.push({
        path: 'context.threadId',
        code: 'invalid_type',
        message: 'threadId must be a short identifier.',
      });
    } else context.threadId = raw.threadId;
  }
  if (raw.history !== undefined) {
    if (!Array.isArray(raw.history)) {
      errors.push({
        path: 'context.history',
        code: 'invalid_type',
        message: 'history must be an array.',
      });
    } else if (raw.history.length > SPECULATE_MAX_HISTORY_MESSAGES) {
      errors.push({
        path: 'context.history',
        code: 'too_big',
        message: `history must contain at most ${SPECULATE_MAX_HISTORY_MESSAGES} messages.`,
      });
    } else {
      raw.history.forEach((item, index) => {
        const path = `context.history[${index}]`;
        if (!isRecord(item)) {
          errors.push({
            path,
            code: 'invalid_type',
            message: 'Each history message must be an object.',
          });
          return;
        }
        const role = item.role;
        const content = item.content;
        if (role !== 'user' && role !== 'assistant') {
          errors.push({
            path: `${path}.role`,
            code: 'invalid_role',
            message: 'Role must be user or assistant.',
          });
          return;
        }
        if (
          typeof content !== 'string' ||
          !content.trim() ||
          content.length > SPECULATE_MAX_HISTORY_CHARS
        ) {
          errors.push({
            path: `${path}.content`,
            code: 'invalid_type',
            message: `content must be a non-empty string of at most ${SPECULATE_MAX_HISTORY_CHARS} characters.`,
          });
          return;
        }
        if (hasControlCharacters(content)) {
          errors.push({
            path: `${path}.content`,
            code: 'invalid_type',
            message: 'content contains control characters.',
          });
          return;
        }
        context.history.push({ role, content });
      });
    }
  }
  context.pinSelectedModel = isExplicitCatalogModelId(context.modelId);
  return context;
}

function parseProviderConfig(
  value: unknown,
  errors: ValidationIssue[],
): SpeculationProviderConfig | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    errors.push({
      path: 'providerConfig',
      code: 'invalid_type',
      message: 'providerConfig must be an object.',
    });
    return undefined;
  }
  const provider = value.provider;
  if (typeof provider !== 'string' || !Object.hasOwn(providers, provider)) {
    errors.push({
      path: 'providerConfig.provider',
      code: 'invalid_provider',
      message: 'Select a supported provider.',
    });
    return undefined;
  }
  const config: SpeculationProviderConfig = { provider: provider as Provider };
  if (value.apiKey !== undefined) {
    if (typeof value.apiKey !== 'string' || !/^[!-~]{8,512}$/.test(value.apiKey)) {
      errors.push({
        path: 'providerConfig.apiKey',
        code: 'invalid_api_key',
        message: 'Invalid API key format.',
      });
    } else config.apiKey = value.apiKey;
  }
  if (value.upstreamModel !== undefined) {
    if (
      typeof value.upstreamModel !== 'string' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(value.upstreamModel)
    ) {
      errors.push({
        path: 'providerConfig.upstreamModel',
        code: 'invalid_model',
        message: 'Invalid upstream model identifier.',
      });
    } else config.upstreamModel = value.upstreamModel;
  }
  return config;
}

/**
 * Validate an untrusted `POST /api/chat/speculate` payload. Unknown keys are
 * rejected, sizes are bounded, and only the two documented actions exist.
 */
export function validateSpeculationRequest(payload: unknown): SpeculationValidation {
  const errors: ValidationIssue[] = [];
  if (!isRecord(payload)) {
    return {
      ok: false,
      errors: [{ path: '', code: 'invalid_type', message: 'Request body must be a JSON object.' }],
    };
  }
  const action = payload.action ?? 'prefetch';
  if (action !== 'prefetch' && action !== 'commit') {
    return {
      ok: false,
      errors: [
        { path: 'action', code: 'invalid_action', message: 'action must be prefetch or commit.' },
      ],
    };
  }
  const allowedKeys = new Set(
    action === 'prefetch'
      ? ['action', 'draft', 'context', 'providerConfig']
      : ['action', 'prompt', 'speculationId', 'context', 'providerConfig'],
  );
  for (const key of Object.keys(payload)) {
    if (!allowedKeys.has(key)) {
      errors.push({ path: key, code: 'unrecognized_key', message: `Unknown key "${key}".` });
    }
  }
  const providerConfig = parseProviderConfig(payload.providerConfig, errors);

  if (action === 'commit') {
    const prompt = payload.prompt;
    if (
      typeof prompt !== 'string' ||
      !prompt.trim() ||
      prompt.length > SPECULATE_MAX_PROMPT_CHARS
    ) {
      errors.push({
        path: 'prompt',
        code: 'invalid_type',
        message: `prompt must be a non-empty string of at most ${SPECULATE_MAX_PROMPT_CHARS} characters.`,
      });
    } else if (hasControlCharacters(prompt)) {
      errors.push({
        path: 'prompt',
        code: 'invalid_type',
        message: 'prompt contains control characters.',
      });
    }
    if (payload.speculationId !== undefined) {
      if (typeof payload.speculationId !== 'string' || !ID_PATTERN.test(payload.speculationId)) {
        errors.push({
          path: 'speculationId',
          code: 'invalid_type',
          message: 'speculationId must be a short identifier.',
        });
      }
    }
    const context = parseContext(payload.context, errors);
    if (errors.length > 0) return { ok: false, errors };
    return {
      ok: true,
      data: {
        action: 'commit',
        prompt: (payload.prompt as string).trim(),
        context,
        ...(typeof payload.speculationId === 'string'
          ? { speculationId: payload.speculationId }
          : {}),
        ...(providerConfig ? { providerConfig } : {}),
      },
    };
  }

  const draft = payload.draft;
  if (typeof draft !== 'string' || !draft.trim() || draft.length > SPECULATE_MAX_DRAFT_CHARS) {
    errors.push({
      path: 'draft',
      code: 'invalid_type',
      message: `draft must be a non-empty string of at most ${SPECULATE_MAX_DRAFT_CHARS} characters.`,
    });
  } else if (hasControlCharacters(draft)) {
    errors.push({
      path: 'draft',
      code: 'invalid_type',
      message: 'draft contains control characters.',
    });
  }

  const context = parseContext(payload.context, errors);

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    data: {
      action: 'prefetch',
      draft: (draft as string).trim(),
      context,
      ...(providerConfig ? { providerConfig } : {}),
    },
  };
}

// ----------------------------------------------------------------------------
// Ephemeral owner-scoped LRU cache
// ----------------------------------------------------------------------------

export interface SpeculativeCacheOptions {
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
}

export class SpeculativeCache {
  private readonly entries = new Map<string, SpeculativeEntry>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: SpeculativeCacheOptions = {}) {
    this.maxEntries = options.maxEntries ?? SPECULATION_CACHE_MAX_ENTRIES;
    this.ttlMs = options.ttlMs ?? SPECULATION_CACHE_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  private key(scope: string, hash: string, generationKey = ''): string {
    return `${scope}\u0000${hash}\u0000${generationKey}`;
  }

  private isExpired(entry: SpeculativeEntry, at: number): boolean {
    return at >= entry.expiresAt;
  }

  private evictIfNeeded(at: number): void {
    if (this.entries.size < this.maxEntries) return;
    for (const [key, entry] of this.entries) {
      if (this.isExpired(entry, at)) this.entries.delete(key);
    }
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  /** Exact semantic/context lookup; refreshes LRU order on hit. */
  get(scope: string, hash: string, generationKey?: string): SpeculativeEntry | undefined {
    const at = this.now();
    for (const [key, entry] of [...this.entries].reverse()) {
      if (entry.scope !== scope || entry.semanticHash !== hash) continue;
      if (generationKey !== undefined && entryGenerationKey(entry) !== generationKey) continue;
      if (this.isExpired(entry, at)) {
        this.entries.delete(key);
        continue;
      }
      this.entries.delete(key);
      this.entries.set(key, entry);
      return entry;
    }
    return undefined;
  }

  getById(scope: string, id: string): SpeculativeEntry | undefined {
    for (const [key, entry] of this.entries) {
      if (entry.id !== id || entry.scope !== scope) continue;
      if (this.isExpired(entry, this.now())) {
        this.entries.delete(key);
        return undefined;
      }
      return entry;
    }
    return undefined;
  }

  set(entry: SpeculativeEntry): void {
    const at = this.now();
    this.evictIfNeeded(at);
    this.entries.set(
      this.key(entry.scope, entry.semanticHash, entryGenerationKey(entry)),
      entry,
    );
  }

  /**
   * Best semantic match for a submitted prompt within the scope. Only entries
   * at or above `threshold` are returned; ties prefer the newest entry.
   */
  findBestMatch(
    scope: string,
    prompt: string,
    threshold: number = SIMILARITY_THRESHOLD,
    generationKey?: string,
  ): { entry: SpeculativeEntry; similarity: number } | null {
    let best: { entry: SpeculativeEntry; similarity: number } | null = null;
    const at = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.scope !== scope) continue;
      if (generationKey !== undefined && entryGenerationKey(entry) !== generationKey) continue;
      if (this.isExpired(entry, at)) {
        this.entries.delete(key);
        continue;
      }
      const similarity = semanticSimilarity(prompt, entry.draft || entry.core);
      if (similarity < threshold) continue;
      if (
        !best ||
        similarity > best.similarity ||
        (similarity === best.similarity && entry.createdAt > best.entry.createdAt)
      ) {
        best = { entry, similarity };
      }
    }
    return best;
  }

  delete(scope: string, id: string): boolean {
    for (const [key, entry] of this.entries) {
      if (entry.id === id && entry.scope === scope) return this.entries.delete(key);
    }
    return false;
  }

  clear(): void {
    this.entries.clear();
  }

  size(): number {
    return this.entries.size;
  }
}

// Shared within one Node process (same pattern as the RAG store). Kept on
// globalThis so dev-mode module reloads do not orphan in-flight entries.
const globalStore = globalThis as typeof globalThis & {
  __kavoraSpeculativeCache?: SpeculativeCache;
};
export function getSpeculativeCache(): SpeculativeCache {
  globalStore.__kavoraSpeculativeCache ??= new SpeculativeCache();
  return globalStore.__kavoraSpeculativeCache;
}

// ----------------------------------------------------------------------------
// Feature flags
// ----------------------------------------------------------------------------

type EnvLike = Record<string, string | undefined>;

/** `KAVORA_SPECULATION=off` disables speculative execution for the whole server. */
export function isSpeculationEnabled(env: EnvLike = process.env): boolean {
  return env.KAVORA_SPECULATION?.trim().toLowerCase() !== 'off';
}

/** Memory prefetch only runs when server memory sync is on (same gate as /api/rag). */
export function isMemorySyncEnabled(env: EnvLike = process.env): boolean {
  return env.KAVORA_MEMORY_SERVER_SYNC?.trim() === 'on';
}

/** Server provider keys may be spent only when the kill switch is off. */
export function serverProvidersEnabled(env: EnvLike = process.env): boolean {
  return env.KAVORA_SERVER_PROVIDERS?.trim().toLowerCase() !== 'off';
}

// ----------------------------------------------------------------------------
// Pipeline dependencies (injectable for tests)
// ----------------------------------------------------------------------------

export interface SpeculativeEngineDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  env?: EnvLike;
  /** Overrides the first-chunk streamer (tests). */
  streamImpl?: typeof streamProvider;
  /** Overrides the web-search prefetch; return null to report "unavailable". */
  webSearch?: (query: string, signal: AbortSignal) => Promise<WebSource[] | null>;
  /** Overrides the owner-scoped RAG prefetch; return null when unavailable. */
  ragQuery?: (ownerId: string, query: string, signal: AbortSignal) => Promise<RankedChunk[] | null>;
  /** Overrides the connection warm-up. */
  prewarm?: (
    connection: Connection,
    signal: AbortSignal,
  ) => Promise<{ ok: boolean; latencyMs: number; status?: number }>;
}

export interface RunSpeculationInput {
  draft: string;
  scope: string;
  context: SpeculationContext;
  providerConfig?: SpeculationProviderConfig;
  /** Owner id for memory prefetch; omit to skip RAG entirely. */
  ownerId?: string;
  signal?: AbortSignal;
}

function createDeadline(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): {
  signal: AbortSignal;
  dispose: () => void;
} {
  const controller = new AbortController();
  const onCallerAbort = () => {
    if (!controller.signal.aborted) controller.abort(callerSignal?.reason);
  };
  if (callerSignal) {
    if (callerSignal.aborted) onCallerAbort();
    else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timer = setTimeout(() => {
    if (!controller.signal.aborted)
      controller.abort(new DOMException('Speculation deadline exceeded.', 'TimeoutError'));
  }, timeoutMs);
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    (timer as unknown as { unref: () => void }).unref();
  }
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    },
  };
}

function authHeaders(connection: Connection): Record<string, string> {
  if (connection.provider === 'anthropic')
    return { 'x-api-key': connection.apiKey, 'anthropic-version': '2023-06-01' };
  if (connection.provider === 'gemini') return { 'x-goog-api-key': connection.apiKey };
  return { Authorization: `Bearer ${connection.apiKey}` };
}

/**
 * Warm one provider connection (TLS handshake + auth round trip) with a tiny
 * authenticated `GET /models`. Never throws; a 4xx still means the connection
 * is warm, only a transport failure does not.
 */
export async function prewarmConnection(
  connection: Connection,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ ok: boolean; latencyMs: number; status?: number }> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') return { ok: false, latencyMs: 0 };
  const controller = new AbortController();
  const onAbort = () => {
    if (!controller.signal.aborted) controller.abort(options.signal?.reason);
  };
  if (options.signal?.aborted) onAbort();
  else options.signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => {
    if (!controller.signal.aborted)
      controller.abort(new DOMException('Prewarm timed out.', 'TimeoutError'));
  }, options.timeoutMs ?? PREWARM_TIMEOUT_MS);
  const startedAt = performance.now();
  try {
    const response = await fetchImpl(`${providers[connection.provider].base}/models`, {
      method: 'GET',
      headers: { ...authHeaders(connection), Accept: 'application/json' },
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
      signal: controller.signal,
    });
    await response.body?.cancel().catch(() => undefined);
    return {
      ok: response.status < 500,
      latencyMs: Math.max(0, Math.round(performance.now() - startedAt)),
      status: response.status,
    };
  } catch {
    return { ok: false, latencyMs: Math.max(0, Math.round(performance.now() - startedAt)) };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

function newId(): string {
  const randomUUID = globalThis.crypto?.randomUUID?.bind(globalThis.crypto);
  return randomUUID
    ? randomUUID()
    : `spec-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function styleInstruction(style: ResponseStylePreference | undefined): string {
  if (style === 'concise')
    return 'Prefer concise answers when compatible with the higher-priority rules.';
  if (style === 'detailed')
    return 'Prefer detailed answers when compatible with the higher-priority rules.';
  return '';
}

function buildMessages(entry: SpeculativeEntry): RouterMessage[] {
  // Mirror the committed engine: the deep-answer contract applies to the same
  // signals (Think, Detailed style, explicit depth requests) so speculative
  // first chunks and committed answers stay stylistically consistent.
  const depth = detectAnswerDepth(entry.core, {
    extendedThinking: entry.context.extendedThinking,
    responseStyle: entry.context.responseStyle,
  });
  const system = [
    KAVORA_SYSTEM_PROMPT,
    entry.context.extendedThinking
      ? 'Give a concise rationale with relevant assumptions, trade-offs, and edge cases. Do not disclose hidden deliberations.'
      : '',
    depth === 'deep' ? KAVORA_LONGFORM_WRITING_RULES : '',
    styleInstruction(entry.context.responseStyle),
  ]
    .filter(Boolean)
    .join('\n\n');
  const history = entry.context.history
    .filter((message) => message.role !== 'system' && message.content.trim())
    .slice(-SPECULATE_MAX_HISTORY_MESSAGES)
    .map((message) => ({
      role: message.role,
      content: message.content.slice(0, SPECULATE_MAX_HISTORY_CHARS),
    }));
  return [{ role: 'system', content: system }, ...history, { role: 'user', content: entry.core }];
}

interface FirstChunkResult {
  text: string;
  ttftMs?: number;
  error?: string;
}

async function generateFirstChunk(
  entry: SpeculativeEntry,
  lanes: readonly Connection[],
  decision: RouteDecision,
  deps: SpeculativeEngineDeps,
  signal: AbortSignal,
): Promise<FirstChunkResult> {
  if (lanes.length === 0 || decision.instant) return { text: '' };
  const now = deps.now ?? Date.now;
  const controller = new AbortController();
  const onAbort = () => {
    if (!controller.signal.aborted) controller.abort(signal.reason);
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });

  const startedAt = now();
  let text = '';
  let ttftMs: number | undefined;
  let stoppedByUs = false;
  try {
    const stream = streamWithFailover(lanes, buildMessages(entry), controller.signal, {
      ttftBudgetMs: decision.failoverAfterMs || TTFT_FAILOVER_MS,
      maxOutputTokens: SPECULATION_FIRST_CHUNK_MAX_TOKENS,
      temperature: decision.temperature,
      modelId: entry.context.modelId,
      extendedThinking: entry.context.extendedThinking,
      thinkingLevel: decision.thinkingLevel,
      fetchImpl: deps.fetchImpl,
      streamImpl: deps.streamImpl,
      now,
      onLane: (info) => {
        entry.laneSwitches.push({
          provider: info.lane.provider,
          model: info.lane.model,
          index: info.index,
          reason: info.reason,
          ...(info.ttftMs !== undefined ? { ttftMs: Math.round(info.ttftMs) } : {}),
          ...(info.error ? { error: info.error.slice(0, 200) } : {}),
        });
      },
    });
    for await (const piece of stream) {
      if (ttftMs === undefined) ttftMs = now() - startedAt;
      text += piece;
      if (text.length >= SPECULATION_FIRST_CHUNK_MAX_CHARS) {
        stoppedByUs = true;
        // Abort first so the upstream generation stops; then leave the loop.
        controller.abort(new DOMException('Speculative head captured.', 'AbortError'));
        break;
      }
    }
    if (!stoppedByUs) {
      stoppedByUs = true;
      controller.abort(new DOMException('Speculative head captured.', 'AbortError'));
    }
  } catch (error) {
    if (!stoppedByUs && !signal.aborted) {
      return {
        text,
        ttftMs,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  return { text: text.trimStart(), ttftMs };
}

async function prefetchMemory(
  entry: SpeculativeEntry,
  input: RunSpeculationInput,
  deps: SpeculativeEngineDeps,
  signal: AbortSignal,
): Promise<void> {
  const env = deps.env ?? process.env;
  if (!input.ownerId || !isMemorySyncEnabled(env)) return;
  try {
    if (deps.ragQuery) {
      const chunks = await deps.ragQuery(input.ownerId, entry.core, signal);
      entry.prefetch.ragChunks = chunks?.length ?? 0;
      return;
    }
    await ragStore.ensureHydrated(input.ownerId);
    if (signal.aborted) return;
    const result = ragStore.query(entry.core, { ownerId: input.ownerId, topK: 3, maxTokens: 512 });
    entry.prefetch.ragChunks = result.chunks.length;
  } catch {
    // Memory prefetch is a warm-up only; never fail the speculation.
  }
}

async function prefetchWebSearch(
  entry: SpeculativeEntry,
  deps: SpeculativeEngineDeps,
  signal: AbortSignal,
): Promise<void> {
  if (!entry.context.webSearch) return;
  try {
    if (deps.webSearch) {
      const sources = await deps.webSearch(entry.core, signal);
      entry.prefetch.webSources = sources?.length ?? 0;
      return;
    }
    const outcome = await runWebSearch(queryFromUserContent(entry.core), {
      signal,
      fetchImpl: deps.fetchImpl,
      maxResults: 3,
      // Snippets only: the real turn decides whether images are needed.
      includeImages: false,
    });
    if (outcome.ok) entry.prefetch.webSources = outcome.sources.length;
  } catch {
    // Optional warm-up.
  }
}

function prefetchKnowledge(entry: SpeculativeEntry): void {
  try {
    const result = queryKnowledgeIndex({ query: entry.core, limit: 2 });
    entry.prefetch.knowledgeHits = result.entries.filter(
      (item) => item.relevanceScore >= KNOWLEDGE_HIT_SCORE,
    ).length;
  } catch {
    // Pure in-process lookup; ignore.
  }
}

async function prewarmSecondary(
  entry: SpeculativeEntry,
  lanes: readonly Connection[],
  deps: SpeculativeEngineDeps,
  signal: AbortSignal,
): Promise<void> {
  // The primary lane is warmed by the first-chunk generation itself; warm the
  // failover lane so a failover does not pay a cold TLS handshake.
  const secondary = lanes[1];
  if (!secondary) return;
  try {
    const result = deps.prewarm
      ? await deps.prewarm(secondary, signal)
      : await prewarmConnection(secondary, { fetchImpl: deps.fetchImpl, signal });
    if (result.ok) entry.prefetch.prewarmed.push(secondary.provider);
  } catch {
    // Warm-up is best effort.
  }
}

async function executeSpeculation(
  entry: SpeculativeEntry,
  input: RunSpeculationInput,
  deps: SpeculativeEngineDeps,
  cache: SpeculativeCache,
): Promise<SpeculativeEntry> {
  const env = deps.env ?? process.env;
  const deadline = createDeadline(input.signal, SPECULATION_DEADLINE_MS);
  const settings = {
    extendedThinking: entry.context.extendedThinking,
    webSearch: entry.context.webSearch,
    responseStyle: entry.context.responseStyle,
  };
  entry.analysis = analyzePrompt({ prompt: entry.core, history: entry.context.history, settings });
  const { decision, lanes } = routePrompt({
    prompt: entry.core,
    history: entry.context.history,
    settings,
    modelId: entry.context.modelId,
    pinSelectedModel: entry.context.pinSelectedModel,
    env,
    providerConfig: input.providerConfig,
    allowServerProviders: serverProvidersEnabled(env),
  });
  entry.route = describeRoute(decision, lanes);

  if (decision.instant) {
    // Short social replies are not worth a speculative provider call.
    entry.status = 'skipped';
    cache.set(entry);
    deadline.dispose();
    return entry;
  }

  prefetchKnowledge(entry);

  const spendAllowed =
    lanes.length > 0 && (serverProvidersEnabled(env) || Boolean(input.providerConfig?.apiKey));
  const results = await Promise.allSettled([
    prefetchMemory(entry, input, deps, deadline.signal),
    prefetchWebSearch(entry, deps, deadline.signal),
    spendAllowed ? prewarmSecondary(entry, lanes, deps, deadline.signal) : Promise.resolve(),
    spendAllowed
      ? generateFirstChunk(entry, lanes, decision, deps, deadline.signal)
      : Promise.resolve(null),
  ]);
  deadline.dispose();

  const chunkResult = results[3];
  if (input.signal?.aborted || deadline.signal.aborted) {
    // The user kept typing (or went away): the request signal cancelled this
    // pipeline. That is not a failure of the provider, so do not poison the
    // cache entry as one.
    entry.status = 'skipped';
    entry.error = 'Speculation cancelled before completion.';
  } else if (spendAllowed && chunkResult.status === 'fulfilled' && chunkResult.value) {
    const prefix = chunkResult.value.text.slice(0, SPECULATION_FIRST_CHUNK_MAX_CHARS);
    // A speculative prefix bypasses the chat stream parser. Do not display a
    // possible reasoning envelope, even when its opening delimiter is partial.
    entry.firstChunk = prefix.includes('<') || prefix.trimStart().startsWith('{') ? '' : prefix;
    if (chunkResult.value.ttftMs !== undefined) entry.ttftMs = Math.round(chunkResult.value.ttftMs);
    if (chunkResult.value.error && !entry.firstChunk)
      entry.error = chunkResult.value.error.slice(0, 300);
    entry.status = entry.firstChunk ? 'ready' : 'failed';
  } else if (spendAllowed && chunkResult.status === 'rejected') {
    entry.status = 'failed';
    entry.error = 'Speculative generation failed.';
  } else {
    // Nothing to spend: the warm-ups alone are the value of this prefetch.
    entry.status = 'skipped';
    entry.error =
      lanes.length === 0 ? 'No provider lane available.' : 'Server providers are disabled.';
  }

  cache.set(entry);
  return entry;
}

/**
 * Start (or join) the speculative pipeline for a draft and return the entry
 * immediately, plus the promise that settles when the pipeline finishes. The
 * route uses this so it can answer `in-flight` at its deadline while the work
 * keeps populating the cache for the eventual commit.
 */
export function startSpeculation(
  input: RunSpeculationInput,
  deps: SpeculativeEngineDeps = {},
  cache: SpeculativeCache = getSpeculativeCache(),
): { entry: SpeculativeEntry; done: Promise<SpeculativeEntry>; joined: boolean } {
  const draft = input.draft.trim();
  const core = predictDraftCore(draft).core || draft;
  const hash = semanticHash(core);
  const generationKey = speculationContextKey(input.context, input.providerConfig);

  // Only live or finished-with-a-chunk entries are worth joining. A `skipped`
  // or `failed` entry (no lane at the time, provider hiccup) is re-evaluated so
  // a later pause can still produce a chunk.
  const existing = cache.get(input.scope, hash, generationKey);
  if (existing && (existing.status === 'in-flight' || existing.status === 'ready')) {
    const done = existing.promise ?? Promise.resolve(existing);
    return { entry: existing, done, joined: true };
  }

  const now = deps.now ?? Date.now;
  const entry: SpeculativeEntry = {
    id: newId(),
    scope: input.scope,
    semanticHash: hash,
    draft,
    core,
    createdAt: now(),
    expiresAt: now() + SPECULATION_CACHE_TTL_MS,
    status: 'in-flight',
    context: input.context,
    generationKey,
    analysis: analyzePrompt({ prompt: core, history: input.context.history }),
    route: describeRoute(
      routePrompt({
        prompt: core,
        history: input.context.history,
        modelId: input.context.modelId,
        pinSelectedModel: input.context.pinSelectedModel,
      }).decision,
    ),
    prefetch: { ragChunks: 0, knowledgeHits: 0, webSources: 0, prewarmed: [] },
    firstChunk: '',
    laneSwitches: [],
  };
  cache.set(entry);
  const done = executeSpeculation(entry, input, deps, cache).catch((error: unknown) => {
    entry.status = 'failed';
    entry.error = error instanceof Error ? error.message.slice(0, 300) : 'Speculation failed.';
    cache.set(entry);
    return entry;
  });
  entry.promise = done.finally(() => {
    entry.promise = undefined;
  });
  return { entry, done: entry.promise, joined: false };
}

/** Promise form of {@link startSpeculation}: resolves with the finished entry. */
export function runSpeculation(
  input: RunSpeculationInput,
  deps: SpeculativeEngineDeps = {},
  cache: SpeculativeCache = getSpeculativeCache(),
): Promise<SpeculativeEntry> {
  return startSpeculation(input, deps, cache).done;
}

/** Serializable, credential-free view of an entry for API responses. */
export function summarizeEntry(
  entry: SpeculativeEntry,
  now: () => number = Date.now,
): SpeculationSummary {
  const ageMs = Math.max(0, now() - entry.createdAt);
  return {
    status: entry.status,
    speculationId: entry.id,
    semanticHash: entry.semanticHash,
    intent: entry.analysis.intent,
    modality: entry.analysis.modality,
    complexity: entry.analysis.complexity,
    tier: entry.route.tier,
    route: entry.route,
    prefetch: { ...entry.prefetch, prewarmed: [...entry.prefetch.prewarmed] },
    ...(entry.firstChunk ? { firstChunk: entry.firstChunk } : {}),
    ...(entry.ttftMs !== undefined ? { ttftMs: entry.ttftMs } : {}),
    laneSwitches: entry.laneSwitches.map((switchInfo) => ({ ...switchInfo })),
    createdAt: entry.createdAt,
    expiresAt: entry.expiresAt,
    ageMs,
    similarityThreshold: SIMILARITY_THRESHOLD,
    ...(entry.error ? { error: entry.error } : {}),
  };
}

// ----------------------------------------------------------------------------
// Commit: match a submitted prompt against the cache
// ----------------------------------------------------------------------------

export interface SpeculationMatch {
  entry: SpeculativeEntry;
  similarity: number;
  /** True only when a cached leading chunk can be streamed right now. */
  hit: boolean;
  reason?: 'similarity' | 'context' | 'not-ready' | 'no-chunk';
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Find the cache entry for a submitted prompt. A `speculationId` is honoured
 * when it belongs to this scope and still matches; otherwise the closest
 * semantic match at or above the threshold wins. In-flight prefetches are
 * given a short, bounded chance to finish.
 */
export async function findSpeculationMatch(
  cache: SpeculativeCache,
  scope: string,
  prompt: string,
  options: {
    speculationId?: string;
    threshold?: number;
    waitMs?: number;
    signal?: AbortSignal;
    context?: SpeculationContext;
    providerConfig?: SpeculationProviderConfig;
  } = {},
): Promise<SpeculationMatch | null> {
  const threshold = options.threshold ?? SIMILARITY_THRESHOLD;
  const waitMs = options.waitMs ?? SPECULATION_COMMIT_WAIT_MS;
  // Similarity alone is never enough to consume a private generated prefix.
  // Legacy callers that cannot supply the generation context get a safe miss.
  if (!options.context) return null;
  const generationKey = speculationContextKey(options.context, options.providerConfig);
  const entry = options.speculationId ? cache.getById(scope, options.speculationId) : undefined;

  if (entry) {
    const similarity = semanticSimilarity(prompt, entry.draft || entry.core);
    const contextMatches = entryGenerationKey(entry) === generationKey;
    if (similarity < threshold || !contextMatches) {
      const better = cache.findBestMatch(scope, prompt, threshold, generationKey);
      if (better) return finishMatch(better.entry, better.similarity, waitMs, options.signal);
      return {
        entry,
        similarity,
        hit: false,
        reason: contextMatches ? 'similarity' : 'context',
      };
    }
    return finishMatch(entry, similarity, waitMs, options.signal);
  }

  const best = cache.findBestMatch(scope, prompt, threshold, generationKey);
  if (!best) return null;
  return finishMatch(best.entry, best.similarity, waitMs, options.signal);
}

async function finishMatch(
  entry: SpeculativeEntry,
  similarity: number,
  waitMs: number,
  signal?: AbortSignal,
): Promise<SpeculationMatch> {
  if (entry.promise) {
    try {
      await Promise.race([entry.promise, delay(waitMs, signal)]);
    } catch {
      // Deadline or abort: fall through with whatever the entry has now.
    }
  }
  if (entry.status === 'in-flight') return { entry, similarity, hit: false, reason: 'not-ready' };
  if (!entry.firstChunk) return { entry, similarity, hit: false, reason: 'no-chunk' };
  return { entry, similarity, hit: true };
}

export interface SpeculativeHitStreamOptions {
  similarity: number;
  /** Wall-clock ms from request receipt to this stream construction. */
  latencyMs: number;
  /** Estimated prompt size of the submitted prompt (plus history when known). */
  promptText: string;
}

function sse(event: Record<string, unknown>): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

/**
 * Build the SSE body for a speculative hit: the cached leading chunk is
 * enqueued synchronously (first byte in well under a frame), followed by usage
 * metadata and `done`, matching the `/api/chat` event contract so consumers
 * can parse it with the same reader.
 */
export function buildSpeculativeHitStream(
  entry: SpeculativeEntry,
  options: SpeculativeHitStreamOptions,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const chunk = entry.firstChunk;
  const pieces = splitLeadingChunk(chunk);
  const promptTokens = estimateTokens(`${options.promptText}\n${entry.core}`);
  const completionTokens = estimateTokens(chunk);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(': speculative\n\n'));
      for (const piece of pieces) {
        controller.enqueue(encoder.encode(sse({ type: 'delta', content: piece })));
      }
      controller.enqueue(
        encoder.encode(
          sse({
            type: 'meta',
            usage: {
              promptTokens,
              completionTokens,
              totalTokens: promptTokens + completionTokens,
              latencyMs: Math.max(0, Math.round(options.latencyMs)),
              mode: 'live',
              usageSource: 'estimated',
            },
          }),
        ),
      );
      controller.enqueue(encoder.encode(sse({ type: 'done' })));
      controller.close();
    },
  });
}

/** Split the leading chunk into a few frame-sized pieces so it renders progressively. */
export function splitLeadingChunk(chunk: string, maxPieces = 3): string[] {
  const characters = Array.from(chunk.trim());
  if (characters.length === 0) return [];
  const pieceSize = Math.max(40, Math.ceil(characters.length / maxPieces));
  const pieces: string[] = [];
  for (let index = 0; index < characters.length; index += pieceSize) {
    pieces.push(characters.slice(index, index + pieceSize).join(''));
  }
  return pieces;
}
