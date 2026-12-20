import { MODELS, type ModelProvider } from '@/lib/models';

export const providers = {
  // Default server provider and model gateway: OrcaRouter's hosted,
  // OpenAI-compatible endpoint at https://api.orcarouter.ai/v1 (documented:
  // docs.orcarouter.ai — OpenAI-compatible clients keep `/v1`, the Anthropic and
  // Gemini surfaces use the bare host). Listed first so the fallback order also
  // prefers it when KAVORA_PRIMARY_PROVIDER is unset. Model IDs use the
  // gateway's vendor/model names and are taken from its live catalogue
  // (GET /v1/models), e.g. `z-ai/glm-5.3`; the catalogue changes often, so
  // verify it when rotating keys. The provider key and its
  // `TOKENROUTER_API_KEY` slot are kept stable so switching gateway hosts stays
  // a one-line change and existing deployments keep their configured secret.
  tokenrouter: {
    name: 'OrcaRouter',
    env: 'TOKENROUTER_API_KEY',
    base: 'https://api.orcarouter.ai/v1',
    // Every id here is a model the gateway actually serves: no invented or
    // `:free` suffixed ids, so an automatic turn cannot 404. Ordered by product
    // tier: GLM 5.3 is the flagship reasoner, GLM 5.4 the vision/reasoning
    // alternative, DeepSeek V4.1 Flash the low-latency lane at index 2 (used by
    // the fast tier), and `orcarouter/auto` the gateway-chosen live model kept
    // as the last-resort lane.
    models: [
      'z-ai/glm-5.3',
      'z-ai/glm-5.4',
      'deepseek/deepseek-v4.1-flash-1017',
      'orcarouter/auto',
    ],
  },
  // NVIDIA NIM's hosted, OpenAI-compatible API. Model IDs follow NVIDIA's
  // published catalogue (publisher/model); the catalogue changes often, so
  // verify them against GET /v1/models when rotating.
  nvidia: {
    name: 'NVIDIA NIM',
    env: 'NVIDIA_API_KEY',
    base: 'https://integrate.api.nvidia.com/v1',
    models: [
      'meta/llama-3.1-8b-instruct',
      'meta/llama-3.3-70b-instruct',
      'nvidia/nemotron-3.5-lightning-30b-a3b',
    ],
  },
  openai: {
    name: 'OpenAI',
    env: 'OPENAI_API_KEY',
    base: 'https://api.openai.com/v1',
    // gpt-4.1-nano reached its shutdown date (2026-10-23) and is no longer
    // accessible via the OpenAI API. It has been removed from the catalogue;
    // modelAt() falls back to models[0] for any out-of-bounds tier index.
    models: ['gpt-4.1-mini', 'gpt-4.1'],
  },
  anthropic: {
    name: 'Anthropic',
    env: 'ANTHROPIC_API_KEY',
    base: 'https://api.anthropic.com/v1',
    models: ['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-haiku-4-5'],
  },
  gemini: {
    name: 'Google Gemini',
    env: 'GEMINI_API_KEY',
    base: 'https://generativelanguage.googleapis.com/v1beta',
    models: ['gemini-3.8-flash', 'gemini-3.8-flash-lite', 'gemini-3.5-flash-lite'],
  },
  groq: {
    name: 'Groq',
    env: 'GROQ_API_KEY',
    base: 'https://api.groq.com/openai/v1',
    models: ['llama-3.3-70b-versatile', 'openai/gpt-oss-120b', 'llama-3.1-8b-instant'],
  },
  openrouter: {
    name: 'OpenRouter',
    env: 'OPENROUTER_API_KEY',
    base: 'https://openrouter.ai/api/v1',
    models: ['openai/gpt-4.1-mini', 'anthropic/claude-sonnet-4.6', 'google/gemini-3.5-flash-lite'],
  },
} as const;

/**
 * OpenAI-compatible cloud lane that powers Kavora out of the box, backed by the
 * current Pollinations API (`gen.pollinations.ai`). It is only used after every
 * BYOK header and server environment key has been considered, and it never runs
 * inside the unit-test runtime unless a request explicitly opts in with
 * `x-kavora-default-live: true`.
 *
 * Contract (verified against the Pollinations Context7 docs, `/pollinations/pollinations`):
 * - OpenAI-compatible base `https://gen.pollinations.ai/v1`; chat completions at
 *   `POST /v1/chat/completions` with SSE streaming (`stream: true`).
 * - Live model catalogue at `GET /v1/models` (or `/text/models`): model IDs must
 *   be discovered from the catalogue at runtime and never hardcoded.
 * - `Authorization: Bearer <key>` authentication with the server-only
 *   `POLLINATIONS_API_KEY` environment variable (never `NEXT_PUBLIC_*`). When no
 *   key is configured the lane degrades to an anonymous request; upstream auth
 *   failures surface as safe errors and fall back to the local synthesizer.
 */
export const BUILT_IN_LIVE_API_BASE = 'https://gen.pollinations.ai';
/** OpenAI-compatible chat endpoint used for built-in completions (SSE streaming). */
export const BUILT_IN_LIVE_ENDPOINT = `${BUILT_IN_LIVE_API_BASE}/v1/chat/completions`;
/** Live model catalogue used for server-side model discovery. */
export const BUILT_IN_LIVE_MODELS_ENDPOINT = `${BUILT_IN_LIVE_API_BASE}/v1/models`;
/** How long a discovered model is reused before the catalogue is fetched again. */
export const BUILT_IN_LIVE_MODEL_CACHE_TTL_MS = 10 * 60_000;
/** How long a failed discovery is remembered before the catalogue is retried. */
export const BUILT_IN_LIVE_MODEL_ERROR_TTL_MS = 30_000;
/** Hard ceiling for one model-catalogue request. */
export const BUILT_IN_LIVE_MODEL_DISCOVERY_TIMEOUT_MS = 10_000;
/** Safe error thrown when the catalogue cannot be fetched or parsed. */
export const BUILT_IN_LIVE_MODELS_UNAVAILABLE_MESSAGE =
  'Built-in live model catalogue is temporarily unavailable.';
/** Safe error thrown when the catalogue holds no usable chat model. */
export const BUILT_IN_LIVE_MODEL_UNAVAILABLE_MESSAGE =
  'Built-in live model catalogue returned no usable chat model.';
export const REASONING_UNAVAILABLE_MESSAGE =
  'Deep Reasoning is currently unavailable for this model/provider. Choose a supported model or turn off Deep Reasoning to continue.';

/** A safe, typed failure used when no verified reasoning-capable lane exists. */
export class ReasoningUnavailableError extends Error {
  constructor() {
    super(REASONING_UNAVAILABLE_MESSAGE);
    this.name = 'ReasoningUnavailableError';
  }
}
/** Retained for compatibility; live streams now use a per-chunk idle watchdog instead. */
export const BUILT_IN_LIVE_TIMEOUT_MS = 15_000;
/** Per-step timeout for provider streams, including the initial model queue. */
export const STREAM_STEP_TIMEOUT_MS = 60_000;
/** Time allowed for the first upstream chunk, including model thinking time. */
export const STREAM_FIRST_CHUNK_TIMEOUT_MS = STREAM_STEP_TIMEOUT_MS;
/** Maximum idle time between upstream chunks. */
export const STREAM_IDLE_TIMEOUT_MS = STREAM_STEP_TIMEOUT_MS;
/** Hard ceiling for one live stream attempt; leaves time for provider failover. */
export const STREAM_TOTAL_CEILING_MS = 240_000;
/** Maximum time spent in a turn before trying another provider. */
export const PROVIDER_FAILOVER_DEADLINE_MS = 285_000;
/** Upstream statuses that earn one automatic retry before the first token is emitted. */
export const STREAM_RETRYABLE_STATUSES: ReadonlySet<number> = new Set([429, 502, 503, 504]);

/**
 * HTTP status that means "busy right now", never "this request is wrong".
 *
 * Capacity is the one failure that must not end the turn: the same lane on the
 * same model answers as soon as the window opens, so it is waited out with a
 * bounded, Retry-After-aware backoff instead of being surfaced as a quota error.
 */
export const CAPACITY_STATUS = 429;
/**
 * Default total time one stream attempt may spend waiting out capacity (HTTP
 * 429) before the busy response is surfaced to the caller. Deployments raise
 * or lower it with `KAVORA_CAPACITY_RETRY_BUDGET_MS`; `0` restores the old
 * fail-fast behaviour.
 */
export const DEFAULT_CAPACITY_RETRY_BUDGET_MS = 60_000;
/** One upstream `Retry-After` is honored up to this long per wait. */
const MAX_CAPACITY_WAIT_MS = 30_000;
/** Exponential backoff when the upstream sends no `Retry-After`. */
const CAPACITY_BACKOFF_BASE_MS = 500;
const CAPACITY_BACKOFF_MAX_MS = 10_000;

/**
 * Resolved capacity-wait budget for one stream attempt. Read per call so tests
 * and operators can tune (or disable) it without a rebuild.
 */
export function capacityRetryBudgetMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.KAVORA_CAPACITY_RETRY_BUDGET_MS?.trim();
  if (raw === undefined || raw === '') return DEFAULT_CAPACITY_RETRY_BUDGET_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0
    ? Math.floor(parsed)
    : DEFAULT_CAPACITY_RETRY_BUDGET_MS;
}
export const BUILT_IN_LIVE_MAX_CHARACTERS = 200_000;
export const DEFAULT_LIVE_HEADER = 'x-kavora-default-live';

/**
 * Ordered, deduplicated API keys for one provider.
 *
 * A deployment can supply a pool instead of a single secret:
 * - comma- or whitespace-separated values inside the primary variable, e.g.
 *   `OPENROUTER_API_KEY=key-a,key-b`
 * - numbered variables, e.g. `OPENROUTER_API_KEY_2` through `_5`
 *
 * Every key becomes its own failover lane, so one free tier hitting its quota
 * no longer ends the turn while another configured key can still answer.
 * Secrets are read from the server environment only; nothing is logged.
 */
export function providerApiKeys(
  envName: string,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const raw: string[] = [];
  const collect = (value: string | undefined) => {
    if (!value) return;
    for (const part of value.split(/[,\s]+/)) {
      if (part.trim()) raw.push(part.trim());
    }
  };
  collect(env[envName]);
  for (let index = 2; index <= 5; index += 1) collect(env[`${envName}_${index}`]);
  return [...new Set(raw)];
}

export type Provider = keyof typeof providers;
export type Connection = { provider: Provider; model: string; apiKey: string };

/**
 * Which server provider leads this deployment.
 *
 * Order of preference:
 * 1. `KAVORA_PRIMARY_PROVIDER`, but only when that provider's key is present
 *    (a name without a credential cannot serve a turn).
 * 2. OrcaRouter, whenever `TOKENROUTER_API_KEY` is configured. It is the
 *    OpenAI-compatible gateway that serves the flagship catalogue, so every
 *    automatic turn (kavora / kavora-pro / kavora-light) is answered there
 *    first instead of being split across vendor keys.
 * 3. NVIDIA NIM, then Gemini, preserving the historical default order.
 */
export function preferredServerProvider(
  env: Record<string, string | undefined> = process.env,
): Provider | undefined {
  const configured = env.KAVORA_PRIMARY_PROVIDER?.trim();
  if (
    configured &&
    Object.hasOwn(providers, configured) &&
    env[providers[configured as Provider].env]?.trim()
  ) {
    return configured as Provider;
  }
  if (env.TOKENROUTER_API_KEY?.trim()) return 'tokenrouter';
  if (env.NVIDIA_API_KEY?.trim()) return 'nvidia';
  if (env.GEMINI_API_KEY?.trim()) return 'gemini';
  return undefined;
}


function pickerModel(provider: Provider, model: string): (typeof MODELS)[number] | undefined {
  const modelProvider: ModelProvider | Provider = provider === 'gemini' ? 'google' : provider;
  return MODELS.find((entry) => entry.provider === modelProvider && entry.apiModelId === model);
}

/**
 * Explicitly verified reasoning configurations. These are model IDs and API
 * shapes documented by each provider, not inferred from a model's marketing name.
 * Providers/models absent here fail closed whenever Deep Reasoning is requested.
 */
const DOCUMENTED_REASONING_MODELS: Record<Provider, readonly string[]> = {
  // Gateway reasoning is scoped to the two GLM ids whose effort levels OrcaRouter
  // documents for them — `z-ai/glm-5.3` (reasoning_effort low/medium/high) and
  // its free tier `z-ai/glm-5.3-flash-free` (same contract: reasoning_effort
  // low/medium/high + include_reasoning). No other gateway model inherits GLM's
  // reasoning parameters: every id absent from this list fails Deep Reasoning
  // closed instead of receiving GLM's request shape.
  tokenrouter: ['z-ai/glm-5.3', 'z-ai/glm-5.3-flash-free'],
  // No NIM model has a documented reasoning-effort contract here yet, so Deep
  // Reasoning fails closed on this provider.
  nvidia: [],
  openai: [],
  anthropic: ['claude-sonnet-4-6', 'claude-opus-4-6'],
  gemini: ['gemini-3.8-flash', 'gemini-3.5-flash-lite'],
  groq: ['openai/gpt-oss-120b'],
  openrouter: ['anthropic/claude-sonnet-4.6'],
};

export function supportsDocumentedReasoning(provider: Provider, model: string): boolean {
  const picker = pickerModel(provider, model);
  return picker ? picker.supportsThinking : DOCUMENTED_REASONING_MODELS[provider].includes(model);
}

/** The model selected for a provider's verified reasoning lane, if configured. */
export function documentedReasoningModel(provider: Provider): string | undefined {
  return providers[provider].models.find((model) => supportsDocumentedReasoning(provider, model));
}

/**
 * Verified image-input capability per provider/model.
 *
 * Only ids with official documentation that the model accepts image input are
 * listed. Everything else — every Groq text model, unknown BYOK ids, and models
 * whose vision support is not documented — fails closed rather than being sent a
 * text-only request that the user would read as "the photo was analyzed".
 *
 * Sources: OpenAI chat-completions image inputs (`image_url` content parts) for
 * the GPT-4.1 family; Anthropic Messages `image` content blocks for Claude
 * Sonnet/Opus/Haiku 4.x; Gemini `generateContent` `inlineData` parts for the
 * Flash family; OpenRouter passes through the underlying model's vision support.
 */
const DOCUMENTED_VISION_MODELS: Record<Provider, readonly string[]> = {
  // GLM 5.3 is text-only; GLM 5.4 is the gateway's documented image-input
  // model. Every other gateway id stays out of this list.
  tokenrouter: ['z-ai/glm-5.4'],
  // NIM's hosted Llama/Nemotron chat catalogue is text-only for Kavora's models.
  nvidia: [],
  openai: ['gpt-4.1-mini', 'gpt-4.1'],
  anthropic: ['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-haiku-4-5'],
  gemini: ['gemini-3.8-flash', 'gemini-3.8-flash-lite', 'gemini-3.5-flash-lite'],
  // The automatic Groq catalog is text-only. Exact picker/BYOK models are
  // checked independently through supportsDocumentedVision below.
  groq: [],
  openrouter: [
    'openai/gpt-4.1-mini',
    'anthropic/claude-sonnet-4.6',
    'google/gemini-3.5-flash-lite',
  ],
};

/** True only when official docs confirm this exact provider/model pair reads images. */
export function supportsDocumentedVision(provider: Provider, model: string): boolean {
  const picker = pickerModel(provider, model);
  return picker ? picker.supportsVision : DOCUMENTED_VISION_MODELS[provider].includes(model);
}

/** Every model for this provider that is verified to accept image input. */
export function documentedVisionModel(provider: Provider): string | undefined {
  return DOCUMENTED_VISION_MODELS[provider][0];
}

/** Safe, actionable failure for a provider/model that cannot read photos. */
export const VISION_UNSUPPORTED_MESSAGE =
  'The selected model cannot read photos. Choose a photo-capable model, or remove the photos to continue.';

export class VisionUnsupportedError extends Error {
  readonly code = 'vision_unsupported';
  constructor() {
    super(VISION_UNSUPPORTED_MESSAGE);
    this.name = 'VisionUnsupportedError';
  }
}

/** Native request fields for a verified provider/model pair; undefined means fail closed. */
function reasoningRequestFields(
  provider: Provider,
  model: string,
): Record<string, unknown> | undefined {
  if (!supportsDocumentedReasoning(provider, model)) return undefined;
  switch (provider) {
    case 'anthropic':
      return { thinking: { type: 'adaptive' }, output_config: { effort: 'high' } };
    case 'gemini':
      return { thinkingConfig: { thinkingLevel: 'high' } };
    case 'groq':
      if (model === 'qwen/qwen3.8-27b') {
        // Groq documents thinking/instruct switching and hidden or parsed
        // reasoning for Qwen; it does not document GPT-OSS's include_reasoning
        // field for this model.
        return { reasoning_effort: 'high', reasoning_format: 'hidden' };
      }
      // Groq's GPT-OSS reasoning models accept `reasoning_effort` and document
      // `include_reasoning: false` for suppressing the reasoning channel;
      // `reasoning_format` is rejected for these models and cannot be combined
      // with `include_reasoning` (they are mutually exclusive).
      return { reasoning_effort: 'high', include_reasoning: false };
    case 'tokenrouter':
      // OrcaRouter documents `reasoning_effort` (low / medium / high) and
      // `include_reasoning` for GLM 5.3, and this branch is only reachable for
      // the ids in DOCUMENTED_REASONING_MODELS — another gateway model never
      // receives GLM's reasoning fields.
      return { reasoning_effort: 'high', include_reasoning: false };
    case 'openrouter':
      // OpenRouter takes its own `reasoning` object and returns the reasoning
      // channel separately, which Kavora does not replay.
      return { reasoning: { effort: 'high', exclude: true } };
    case 'openai':
    case 'nvidia':
      return undefined;
  }
}
export type Verification = {
  valid: boolean;
  provider: string;
  mode: 'live-cloud' | 'server-env' | 'local-fallback';
  latencyMs: number;
  message: string;
};
export type ProviderImage = { mimeType: string; data: string };
/** Raw PDF bytes are sent only to Gemini as native document input, never as an image. */
export type ProviderPdf = { data: string };
type Message = {
  role: 'system' | 'user' | 'assistant';
  content: string;
  images?: ProviderImage[];
  pdfs?: ProviderPdf[];
};

/** OpenAI-compatible wire format: images ride beside the text as `image_url` data URLs. */
function openAiWireMessages(messages: Message[]): object[] {
  return messages.map((message) =>
    message.images?.length
      ? {
          role: message.role,
          content: [
            ...(message.content ? [{ type: 'text', text: message.content }] : []),
            ...message.images.map((image) => ({
              type: 'image_url',
              image_url: { url: `data:${image.mimeType};base64,${image.data}`, detail: 'high' },
            })),
          ],
        }
      : { role: message.role, content: message.content },
  );
}

/** Anthropic accepts base64 image blocks ahead of the text block. */
function anthropicWireMessages(messages: Message[]): object[] {
  return messages.map((message) =>
    message.images?.length
      ? {
          role: message.role,
          content: [
            ...message.images.map((image) => ({
              type: 'image',
              source: { type: 'base64', media_type: image.mimeType, data: image.data },
            })),
            ...(message.content ? [{ type: 'text', text: message.content }] : []),
          ],
        }
      : { role: message.role, content: message.content },
  );
}

/** Gemini native inlineData parts; documents and images precede the turn's text. */
function geminiParts(message: Message): object[] {
  return [
    ...(message.images ?? []).map((image) => ({
      inlineData: { mimeType: image.mimeType, data: image.data },
    })),
    ...(message.pdfs ?? []).map((pdf) => ({
      inlineData: { mimeType: 'application/pdf', data: pdf.data },
    })),
    ...(message.content ? [{ text: message.content }] : []),
  ];
}
export const isProvider = (value: unknown): value is Provider =>
  typeof value === 'string' && Object.hasOwn(providers, value);
export const isModel = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(value);
export const isApiKey = (value: unknown): value is string =>
  typeof value === 'string' && /^[!-~]{8,512}$/.test(value);

export function resolveConnection(headers: Headers, fallback?: Provider): Connection | null {
  const provider = headers.get('x-kavora-provider') ?? fallback;
  if (!isProvider(provider)) return null;
  const model = headers.get('x-kavora-model') ?? providers[provider].models[0];
  const apiKey =
    headers.get('x-kavora-api-key') ??
    (typeof window === 'undefined' ? process.env[providers[provider].env] : undefined);
  return isModel(model) && isApiKey(apiKey) ? { provider, model, apiKey } : null;
}

function runtimeEnv(key: string): string | undefined {
  try {
    return typeof process === 'undefined' ? undefined : process.env[key];
  } catch {
    return undefined;
  }
}

function readOptionalHeader(headers: Headers, name: string): string | null {
  try {
    return headers.get(name);
  } catch {
    return null;
  }
}

/** True inside the unit-test runtime (vitest/jest), where live network calls are skipped. */
export function isTestRuntime(): boolean {
  return runtimeEnv('NODE_ENV') === 'test' || Boolean(runtimeEnv('VITEST'));
}

/**
 * Resolve what the built-in lane advertises for the current request: the cached,
 * server-discovered model id once it is known, otherwise `null` so the route
 * writes its generic enabled marker. The model itself is only ever chosen
 * server-side from the live catalogue — nothing is hardcoded here.
 */
export function resolveBuiltInLiveModel(headers = new Headers()): string | null {
  return isBuiltInLiveEnabled(headers) ? peekBuiltInLiveModelId() : null;
}

/** Whether the built-in keyless lane is enabled for the current request. */
export function isBuiltInLiveEnabled(headers = new Headers()): boolean {
  const override = readOptionalHeader(headers, DEFAULT_LIVE_HEADER);
  return override === 'true' || (override !== 'false' && !isTestRuntime());
}

/**
 * Server-only Pollinations API key (`POLLINATIONS_API_KEY`). Read lazily so
 * tests can stub the environment per call, guarded so browser bundles can never
 * reach it, and never forwarded to the client or exposed via `NEXT_PUBLIC_*`.
 */
export function builtInLiveApiKey(): string | undefined {
  if (typeof window !== 'undefined') return undefined;
  const key = runtimeEnv('POLLINATIONS_API_KEY')?.trim();
  return key ? key : undefined;
}

/**
 * Bearer authentication for the current Pollinations API. Empty when no key is
 * configured (the lane then degrades to an anonymous upstream request).
 */
export function builtInLiveAuthHeaders(): Record<string, string> {
  const key = builtInLiveApiKey();
  return key ? { Authorization: `Bearer ${key}` } : {};
}

/**
 * Models whose `high` reasoning-effort level is documented model by model by
 * the upstream provider. The live catalogue only advertises that the
 * `reasoning_effort` parameter is honored; it does not list the accepted effort
 * levels ("Reasoning effort levels ... remain model-specific", Pollinations
 * API docs, Models → Chat parameters), so parameter presence alone never
 * verifies `high`. A model absent from this registry fails closed for Deep
 * Reasoning even when the catalogue advertises the parameter.
 *
 * - `openai/gpt-5.4-nano` (Pollinations' default text model, free): the
 *   Pollinations API docs use exactly this model with `"reasoning_effort":
 *   "high"` in the Reasoning example, and its route forwards `reasoning_effort`
 *   (`CHAT_PARAMETERS.azureGpt`). Azure OpenAI documents `high` for the GPT-5.x
 *   reasoning family.
 * - `openai/gpt-oss-20b` (free, routed through OVH GPT-OSS): OpenAI's GPT-OSS
 *   model card documents `low`, `medium`, and `high` reasoning effort, and its
 *   route forwards `reasoning_effort` (`CHAT_PARAMETERS.ovhGptOss`).
 *
 * Reviewed 2026-12-03 against `pollinations/pollinations@main` APIDOCS.md and
 * shared/registry. Adding a model here requires a documented `high` level.
 */
const DOCUMENTED_HIGH_EFFORT_MODELS: ReadonlySet<string> = new Set([
  'openai/gpt-5.4-nano',
  'openai/gpt-oss-20b',
]);

/** True only when `high` reasoning effort is documented for this catalogue model. */
export function supportsDocumentedHighReasoningEffort(model: string): boolean {
  return DOCUMENTED_HIGH_EFFORT_MODELS.has(model);
}

/**
 * Health as reported by the catalogue. `unknown` means the entry carried no
 * usable health metadata and must never be treated as confirmed healthy.
 */
export type BuiltInLiveHealth = 'healthy' | 'unhealthy' | 'unknown';

/** One usable entry from the live Pollinations model catalogue. */
export interface BuiltInLiveModel {
  id: string;
  /** `paid_only: true` models bill the server key; the built-in lane prefers free ones. */
  paidOnly: boolean;
  /** True unless the catalogue explicitly reports a non-healthy status. */
  healthy: boolean;
  /** Catalogue health, including the unverified `unknown` state. */
  healthStatus: BuiltInLiveHealth;
  /** True only when the catalogue explicitly reports `status: "healthy"`. */
  healthVerified: boolean;
  community: boolean;
  /** True only when the catalogue explicitly advertises chat completions. */
  supportsChatCompletions: boolean;
  /**
   * Pollinations documents `supports_streaming: false` as "the upstream does
   * not stream" and omits the field when the model streams. Entries that
   * explicitly opt out are rejected during parsing, so this is true for every
   * parsed model.
   */
  supportsStreaming: boolean;
  /** True when catalogue metadata advertises reasoning support. */
  reasoning: boolean;
  /** True when `supported_parameters` includes `reasoning_effort`. */
  supportsReasoningEffort: boolean;
  /** True only when `high` effort is documented for this exact model. */
  supportsHighEffort: boolean;
  /** True when the catalogue advertises image input for this model. */
  supportsVision: boolean;
  /**
   * True only when the catalogue explicitly advertises function calling
   * (`tools` in `supported_parameters` or a tool-calling capability). A model
   * that does not advertise it is never sent a `tools` array.
   */
  supportsTools: boolean;
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : undefined;
}

/**
 * Validate one catalogue entry for the built-in chat lane. Returns `null` when
 * the model cannot serve the required OpenAI-compatible streaming chat path
 * (not a text model, no `/v1/chat/completions` support, or `supports_streaming:
 * false`), so an unsupported model is never silently used.
 */
export function parseBuiltInLiveModel(entry: unknown): BuiltInLiveModel | null {
  if (typeof entry !== 'object' || entry === null) return null;
  const record = entry as Record<string, unknown>;
  const id = typeof record.id === 'string' ? record.id.trim() : '';
  if (!isModel(id)) return null;

  const category = typeof record.category === 'string' ? record.category : undefined;
  const outputs = stringList(record.output_modalities);
  // Every explicit signal must indicate text; contradictory metadata (or none
  // at all) rejects the model rather than guessing.
  if (category !== undefined && category !== 'text') return null;
  if (outputs !== undefined && !outputs.includes('text')) return null;
  if (category === undefined && outputs === undefined) return null;

  const endpoints = stringList(record.supported_endpoints);
  // Preserve ordinary discovery's existing compatibility behavior when a
  // catalogue omits capability metadata, but reject explicit incompatibility.
  if (endpoints && !endpoints.includes('/v1/chat/completions')) return null;

  // Streaming is documented by a dedicated field, not by `supported_parameters`.
  // `false` means the whole answer is buffered: unfit for token streaming.
  // `true` and an omitted field both mean the model streams.
  const supportsStreaming = record.supports_streaming;
  if (supportsStreaming === false) return null;
  if (supportsStreaming !== undefined && typeof supportsStreaming !== 'boolean') return null;

  const capabilities = stringList(record.capabilities);
  const parameters = stringList(record.supported_parameters);
  const reasoning = record.reasoning === true || capabilities?.includes('reasoning') === true;
  // Parameter presence proves the control is honored, never the accepted levels.
  const supportsReasoningEffort = parameters?.includes('reasoning_effort') ?? false;
  const inputs = stringList(record.input_modalities);
  const supportsVision =
    inputs?.includes('image') === true ||
    capabilities?.some(
      (capability) =>
        capability === 'vision' || capability === 'image' || capability === 'multimodal',
    ) === true;

  const health = record.health;
  const rawHealth =
    typeof health === 'object' && health !== null
      ? (health as { status?: unknown }).status
      : undefined;
  const healthStatus: BuiltInLiveHealth =
    rawHealth === 'healthy' ? 'healthy' : rawHealth === undefined ? 'unknown' : 'unhealthy';
  return {
    id,
    paidOnly: record.paid_only === true,
    healthy: healthStatus !== 'unhealthy',
    healthStatus,
    healthVerified: healthStatus === 'healthy',
    community: record.community === true,
    supportsChatCompletions: endpoints?.includes('/v1/chat/completions') === true,
    supportsStreaming: true,
    reasoning,
    supportsReasoningEffort,
    supportsHighEffort: reasoning && supportsDocumentedHighReasoningEffort(id),
    supportsVision,
    supportsTools:
      parameters?.includes('tools') === true ||
      capabilities?.some((capability) =>
        ['tool_calling', 'tools', 'function_calling'].includes(capability),
      ) === true,
  };
}

type BuiltInModelRequirements = {
  requireReasoning?: boolean;
  preferReasoning?: boolean;
  requireVision?: boolean;
  /** Only select a model which advertises function calling. */
  requireTools?: boolean;
};

/**
 * Pick the built-in chat model from a raw `GET /v1/models` payload. Free,
 * healthy, official models win and catalogue order breaks ties. When
 * `preferReasoning` is true, models documented to support `high` effort are
 * prioritized. When `requireReasoning` is true, only a model that is
 * documented for `high` effort, advertises `reasoning` and `reasoning_effort`,
 * serves `/v1/chat/completions`, streams, and has verified healthy catalogue
 * status is eligible — anything less fails closed. Per the Pollinations library
 * rules no model name is hardcoded: a model is only ever chosen from the live
 * catalogue that was actually fetched.
 */
export function selectBuiltInLiveModel(
  payload: unknown,
  options: BuiltInModelRequirements = {},
): BuiltInLiveModel | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) return null;
  const usable = data
    .map(parseBuiltInLiveModel)
    .filter((model): model is BuiltInLiveModel => model !== null)
    .filter(
      (model) =>
        !options.requireReasoning ||
        (model.reasoning &&
          model.supportsReasoningEffort &&
          model.supportsHighEffort &&
          model.supportsChatCompletions &&
          model.supportsStreaming &&
          // A reasoning lane needs confirmed health: missing metadata is unknown,
          // never healthy.
          model.healthVerified),
    )
    .filter((model) => !options.requireVision || model.supportsVision)
    .filter((model) => !options.requireTools || model.supportsTools);
  if (usable.length === 0) return null;
  return [...usable].sort((a, b) => {
    if (options.requireVision && a.supportsVision !== b.supportsVision) {
      return Number(b.supportsVision) - Number(a.supportsVision);
    }
    if (options.preferReasoning) {
      const aVerified = Number(a.supportsHighEffort);
      const bVerified = Number(b.supportsHighEffort);
      if (aVerified !== bVerified) return bVerified - aVerified;
      if (a.reasoning !== b.reasoning) return Number(b.reasoning) - Number(a.reasoning);
    }
    return (
      Number(a.paidOnly) - Number(b.paidOnly) ||
      Number(!a.healthy) - Number(!b.healthy) ||
      Number(a.community) - Number(b.community)
    );
  })[0]!;
}

type DiscoveryCache = {
  inflight?: Promise<BuiltInLiveModel>;
  model?: { value: BuiltInLiveModel; expiresAt: number };
  failure?: { reason: Error; expiresAt: number };
};

// Capability requirements are part of the cache key: normal discovery, strict
// reasoning discovery, failures, and concurrent work never share results.
type DiscoveryMode = 'normal' | 'preferred' | 'reasoning' | 'vision' | 'reasoning-vision';
let discoveryCache = new Map<DiscoveryMode | `tools-${DiscoveryMode}`, DiscoveryCache>();

/** Drop the cached catalogue selection (test hook and redeploy hygiene). */
export function resetBuiltInLiveModelCache(): void {
  discoveryCache = new Map();
}

/** The ordinary cached model id without refetching, or `null` before discovery. */
export function peekBuiltInLiveModelId(): string | null {
  const cached = discoveryCache.get('normal')?.model;
  return cached && cached.expiresAt > Date.now() ? cached.value.id : null;
}

async function fetchBuiltInLiveModelCatalogue(
  fetchImpl: typeof fetch,
  options: BuiltInModelRequirements = {},
): Promise<BuiltInLiveModel> {
  if (typeof fetchImpl !== 'function') throw new Error(BUILT_IN_LIVE_MODELS_UNAVAILABLE_MESSAGE);
  let response: Response;
  try {
    response = await fetchImpl(BUILT_IN_LIVE_MODELS_ENDPOINT, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...builtInLiveAuthHeaders(),
      },
      signal: AbortSignal.timeout(BUILT_IN_LIVE_MODEL_DISCOVERY_TIMEOUT_MS),
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(BUILT_IN_LIVE_MODELS_UNAVAILABLE_MESSAGE);
    }
    const payload: unknown = await response.json();
    const model = selectBuiltInLiveModel(payload, options);
    if (!model && options.requireReasoning) throw new ReasoningUnavailableError();
    if (!model) throw new Error(BUILT_IN_LIVE_MODEL_UNAVAILABLE_MESSAGE);
    return model;
  } catch (error) {
    if (
      error instanceof ReasoningUnavailableError ||
      (error instanceof Error &&
        (error.message === BUILT_IN_LIVE_MODELS_UNAVAILABLE_MESSAGE ||
          error.message === BUILT_IN_LIVE_MODEL_UNAVAILABLE_MESSAGE))
    ) {
      throw error;
    }
    // Network failures, timeouts and malformed bodies collapse to one safe,
    // secret-free message; the caller falls back to the local synthesizer.
    throw new Error(BUILT_IN_LIVE_MODELS_UNAVAILABLE_MESSAGE);
  }
}

/**
 * Server-side model discovery: resolve a currently available text model from
 * `GET /v1/models` that supports `/v1/chat/completions` and streaming. The
 * result is cached with a TTL and a single shared in-flight request so the
 * catalogue is never fetched per message; failures are remembered briefly and
 * retried afterwards. Errors are safe and secret-free.
 */
export async function resolveBuiltInLiveModelEntry(
  options: BuiltInModelRequirements & { fetchImpl?: typeof fetch; now?: () => number } = {},
): Promise<BuiltInLiveModel> {
  const now = options.now ?? Date.now;
  const requireReasoning = options.requireReasoning === true;
  const requireVision = options.requireVision === true;
  const mode = requireVision
    ? requireReasoning
      ? 'reasoning-vision'
      : 'vision'
    : requireReasoning
      ? 'reasoning'
      : options.preferReasoning
        ? 'preferred'
        : 'normal';
  const key = options.requireTools ? (`tools-${mode}` as const) : mode;
  const cache = discoveryCache.get(key) ?? {};
  discoveryCache.set(key, cache);
  if (cache.model && cache.model.expiresAt > now()) return cache.model.value;
  if (cache.failure && cache.failure.expiresAt > now()) throw cache.failure.reason;
  if (!cache.inflight) {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const startedAt = now();
    cache.inflight = fetchBuiltInLiveModelCatalogue(fetchImpl, {
      requireReasoning,
      preferReasoning: options.preferReasoning,
      requireVision,
      requireTools: options.requireTools,
    })
      .then((model) => {
        cache.model = {
          value: model,
          expiresAt: startedAt + BUILT_IN_LIVE_MODEL_CACHE_TTL_MS,
        };
        cache.failure = undefined;
        return model;
      })
      .catch((error: unknown) => {
        const reason =
          error instanceof Error ? error : new Error(BUILT_IN_LIVE_MODELS_UNAVAILABLE_MESSAGE);
        cache.failure = {
          reason,
          expiresAt: startedAt + BUILT_IN_LIVE_MODEL_ERROR_TTL_MS,
        };
        throw reason;
      })
      .finally(() => {
        cache.inflight = undefined;
      });
  }
  return cache.inflight;
}

export async function resolveBuiltInLiveModelId(
  options: {
    fetchImpl?: typeof fetch;
    now?: () => number;
    requireReasoning?: boolean;
    preferReasoning?: boolean;
  } = {},
): Promise<string> {
  const model = await resolveBuiltInLiveModelEntry(options);
  return model.id;
}

/** Keys the built-in streamer must not forward upstream. */
const DROPPED_HEADERS = new Set([
  'connection',
  'content-length',
  'host',
  'keep-alive',
  'proxy-authorization',
  'te',
  'transfer-encoding',
  'upgrade',
  'accept-encoding',
  'authorization',
  'cookie',
]);

function outboundHeaders(source?: HeadersInit): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream, application/json',
  };
  const entries =
    source instanceof Headers
      ? Array.from(source.entries())
      : Object.entries(Object.fromEntries(new Headers(source ?? {})));
  // Never forward an unrelated credential (such as a stale x-kavora-api-key) upstream.
  for (const [name, value] of entries) {
    const lower = name.toLowerCase();
    if (DROPPED_HEADERS.has(lower) || lower.startsWith('x-kavora-') || lower.startsWith('x-')) {
      continue;
    }
    headers[name] = value;
  }
  return headers;
}

const STREAM_RETRY_DELAY_MS = 250;
const MAX_RETRY_AFTER_MS = 5_000;

function setWatchdogTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(fn, ms);
  // Never keep a Node process alive just for the watchdog.
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    (timer as unknown as { unref: () => void }).unref();
  }
  return timer;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    return Math.max(0, timestamp - Date.now());
  }
  return null;
}

type StreamWatchdog = {
  /** AbortSignal wired into the upstream fetch and body reader. */
  signal: AbortSignal;
  /** Reset the idle countdown. Call every time an upstream chunk arrives. */
  poke: () => void;
  /** Clear both timers and detach the caller-signal listener. */
  cancel: () => void;
};

/**
 * Allow `firstChunkMs` for the first chunk, then reset the `idleMs` countdown
 * on each chunk. The `totalMs` ceiling applies across both phases.
 */
function createStreamWatchdog(
  signal: AbortSignal | undefined,
  idleMs: number,
  totalMs: number,
  firstChunkMs = STREAM_FIRST_CHUNK_TIMEOUT_MS,
): StreamWatchdog {
  const controller = new AbortController();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let totalTimer: ReturnType<typeof setTimeout> | undefined;

  const clearTimers = () => {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    if (totalTimer !== undefined) clearTimeout(totalTimer);
    idleTimer = undefined;
    totalTimer = undefined;
  };
  const abortWith = (message: string) => {
    if (controller.signal.aborted) return;
    controller.abort(new DOMException(message, 'TimeoutError'));
    clearTimers();
  };
  const armIdleTimer = (delayMs: number) => {
    if (controller.signal.aborted) return;
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    idleTimer = setWatchdogTimer(() => abortWith('Live stream went idle.'), delayMs);
  };
  const onCallerAbort = () => {
    if (controller.signal.aborted) return;
    controller.abort(signal?.reason);
    clearTimers();
  };
  if (signal) {
    if (signal.aborted) {
      controller.abort(signal.reason);
    } else {
      signal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }
  totalTimer = setWatchdogTimer(
    () => abortWith('Live stream reached its total time ceiling.'),
    totalMs,
  );
  armIdleTimer(firstChunkMs);
  return {
    signal: controller.signal,
    poke: () => armIdleTimer(idleMs),
    cancel: () => {
      clearTimers();
      signal?.removeEventListener('abort', onCallerAbort);
    },
  };
}

const GEMINI_ERROR_LOG_STATUSES = new Set([400, 403, 429]);
const MAX_PROVIDER_ERROR_LOG_BYTES = 8 * 1024;

/** Read a bounded clone so diagnostics do not consume the response used by the caller. */
async function readResponseTextForLog(response: Response): Promise<string> {
  const reader = response.clone().body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength === 0) continue;
      const remaining = MAX_PROVIDER_ERROR_LOG_BYTES - byteLength;
      if (remaining <= 0) {
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      const chunk = value.subarray(0, remaining);
      chunks.push(chunk);
      byteLength += chunk.byteLength;
      if (chunk.byteLength < value.byteLength) {
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } catch {
    return '[upstream response body unavailable]';
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return `${new TextDecoder().decode(bytes)}${truncated ? '\n[upstream body truncated]' : ''}`;
}

/**
 * Redact credentials, request text, and Base64/data-URL payloads before
 * logging Gemini's response body so normal diagnostic details remain intact.
 */
function sanitizeGeminiErrorBody(
  body: string,
  connection: Connection,
  messages: Message[],
): string {
  let safeBody = body;
  const sensitiveValues = [
    connection.apiKey,
    ...messages.flatMap((message) => [
      message.content,
      ...(message.images ?? []).map((image) => image.data),
      ...(message.pdfs ?? []).map((pdf) => pdf.data),
    ]),
  ]
    .filter((value) => value.length >= 8)
    .sort((left, right) => right.length - left.length);
  for (const value of sensitiveValues) safeBody = safeBody.replaceAll(value, '[REDACTED]');
  safeBody = safeBody
    .replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, '[REDACTED_API_KEY]')
    .replace(/\b(?:sk-ant|sk|nvapi|gsk|sk-or)-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_API_KEY]')
    .replace(
      /((?:api[_-]?key|authorization|access[_-]?token|token|secret)[\"']?\s*[:=]\s*[\"']?)[^\"',\s}]+/gi,
      '$1[REDACTED]',
    )
    .replace(/data:[^,;\s]+;base64,[A-Za-z0-9+/=]+/gi, '[REDACTED_DATA_URL]')
    .replace(/[A-Za-z0-9+/]{100,}={0,2}/g, '[REDACTED_BASE64]');
  return safeBody;
}

function observeGeminiErrorResponse(
  connection: Connection,
  messages: Message[],
): (response: Response) => Promise<void> {
  return async (response) => {
    if (!GEMINI_ERROR_LOG_STATUSES.has(response.status)) return;
    const body = await readResponseTextForLog(response);
    console.error('[Gemini] upstream response error', {
      status: response.status,
      body: sanitizeGeminiErrorBody(body, connection, messages),
    });
  };
}

/** Per-attempt capacity configuration: a wait budget and a watchdog poke. */
type CapacityRetry = { budgetMs: number; onWait?: () => void };

/**
 * Effective capacity budget for one stream call. An explicit option always
 * wins; otherwise `noRetry` callers (correction passes, TTFT failover,
 * auxiliary judges) fail fast, while ordinary answer lanes get the
 * environment-resolved budget — so even the fast tier waits out a busy model.
 */
function effectiveCapacityBudgetMs(options: {
  noRetry?: boolean;
  capacityRetryBudgetMs?: number;
}): number {
  if (options.capacityRetryBudgetMs !== undefined) {
    return Math.max(0, Math.floor(options.capacityRetryBudgetMs));
  }
  return options.noRetry ? 0 : capacityRetryBudgetMs();
}

/**
 * How long to wait before the next capacity attempt: the upstream's own
 * `Retry-After` when it fits the remaining budget, otherwise jittered
 * exponential backoff (the jitter spreads a synchronized burst of clients that
 * all observed the same 429). Returns null once the budget is spent.
 */
function capacityWaitMs(
  attempt: number,
  response: Response,
  remainingBudgetMs: number,
): number | null {
  if (remainingBudgetMs < 100) return null;
  const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('retry-after') ?? null);
  const backoffMs = Math.min(
    CAPACITY_BACKOFF_MAX_MS,
    CAPACITY_BACKOFF_BASE_MS * 2 ** (attempt - 1),
  );
  const jitteredMs = Math.round(backoffMs * (0.8 + Math.random() * 0.4));
  const targetMs =
    retryAfterMs !== null && retryAfterMs > 0
      ? Math.min(retryAfterMs, MAX_CAPACITY_WAIT_MS)
      : jitteredMs;
  return Math.min(targetMs, remainingBudgetMs);
}

/**
 * Open an upstream response with automatic retries before the first token.
 *
 * - HTTP 502/503/504 earn one retry when `retry` is set.
 * - HTTP 429 (capacity) is waited out on the same lane and model for the
 *   configured budget with Retry-After-aware backoff; only a spent budget
 *   surfaces the busy response. This is what keeps a selected flagship model
 *   answering under load instead of erroring with "at capacity".
 *
 * The retry can only happen before the first token is emitted — once the
 * response body starts streaming, mid-stream failures propagate to the caller.
 */
async function fetchUpstreamWithRetry(
  fetchImpl: typeof fetch,
  input: Parameters<typeof fetch>[0],
  init: RequestInit,
  retry = true,
  onResponse?: (response: Response) => Promise<void>,
  capacity?: CapacityRetry,
): Promise<Response> {
  const signal = init.signal ?? undefined;
  let transientAttempts = 0;
  let capacityAttempt = 0;
  let capacitySpentMs = 0;
  for (;;) {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    const response = await fetchImpl(input, init);
    if (onResponse) await onResponse(response).catch(() => undefined);
    if (response.ok) return response;

    if (response.status === CAPACITY_STATUS && (capacity?.budgetMs ?? 0) > 0) {
      capacityAttempt += 1;
      const waitMs = capacityWaitMs(
        capacityAttempt,
        response,
        capacity!.budgetMs - capacitySpentMs,
      );
      if (waitMs !== null) {
        capacitySpentMs += waitMs;
        await response.body?.cancel().catch(() => undefined);
        // A deliberate capacity wait must not read as a silent lane: reset the
        // stream watchdog so the wait counts against the capacity budget, not
        // the first-chunk window.
        capacity?.onWait?.();
        await abortableSleep(waitMs, signal);
        continue;
      }
      // Budget spent: fall through to the ordinary transient path below.
    }

    transientAttempts += 1;
    if (
      !retry ||
      transientAttempts >= 2 ||
      !STREAM_RETRYABLE_STATUSES.has(response.status)
    ) {
      return response;
    }
    const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('retry-after') ?? null);
    if (retryAfterMs !== null && retryAfterMs > MAX_RETRY_AFTER_MS) {
      return response;
    }
    const delayMs = retryAfterMs !== null ? Math.max(50, retryAfterMs) : STREAM_RETRY_DELAY_MS;
    // The first attempt produced no tokens yet: give a transient upstream one more shot.
    await response.body?.cancel().catch(() => undefined);
    await abortableSleep(delayMs, signal);
  }
}

/** Extract the exact text delta out of one upstream SSE/JSON frame. */
export function extractStreamText(payload: unknown): string | undefined {
  if (typeof payload === 'string') return payload || undefined;
  if (typeof payload !== 'object' || payload === null) return undefined;
  const event = payload as {
    choices?: Array<{
      delta?: { content?: unknown };
      message?: { content?: unknown };
      text?: unknown;
    }>;
    delta?: { content?: unknown };
    text?: unknown;
    content?: unknown;
  };
  const candidates = [
    event.choices?.[0]?.delta?.content,
    event.choices?.[0]?.message?.content,
    event.choices?.[0]?.text,
    event.delta?.content,
    event.text,
    event.content,
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    if (!candidate) continue;
    return candidate;
  }
  return undefined;
}

/**
 * Normalize upstream bytes into an async iterator of text deltas. Both SSE
 * (`data: {...}` / `data: [DONE]`) and a single JSON completion body are
 * supported, so a proxy that buffers the answer still streams correctly.
 * `onChunk` fires every time a raw upstream chunk arrives (used by the idle watchdog).
 */
export async function* iterateCompletionStream(
  body: ReadableStream<Uint8Array>,
  onChunk?: () => void,
  onFinish?: (reason: 'length' | 'stop' | 'other') => void,
  /** Receives every parsed JSON frame, for tool-call reassembly. */
  onFrame?: (event: unknown) => void,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let pendingRaw = '';
  let sawEventStream = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      onChunk?.();
      buffer += decoder.decode(value, { stream: true });
      // A JSON/plain-text body has no "data:" frames; keep it intact until the end.
      if (!sawEventStream) {
        const trimmed = buffer.trimStart();
        if (!trimmed) continue;
        if (!trimmed.startsWith('data:')) {
          pendingRaw += buffer;
          buffer = '';
          continue;
        }
      }
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        if (!line.startsWith('data:')) continue;
        sawEventStream = true;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(data);
        } catch {
          continue;
        }
        const finish = extractFinishReason(
          'openai',
          parsed as Parameters<typeof extractFinishReason>[1],
        );
        if (finish) onFinish?.(finish);
        onFrame?.(parsed);
        const text = extractStreamText(parsed);
        if (text) yield text;
      }
    }

    buffer += decoder.decode();
    if (!sawEventStream) {
      // One non-streaming JSON completion body.
      const source = (pendingRaw + buffer).trim();
      if (!source) return;
      if (/^data:/.test(source)) {
        for (const line of source.split(/\r?\n/)) {
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          try {
            const tailFrame: unknown = JSON.parse(payload);
            onFrame?.(tailFrame);
            const text = extractStreamText(tailFrame);
            if (text) yield text;
          } catch {
            /* Ignore malformed frames. */
          }
        }
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(source);
      } catch {
        // A plain-text body is an upstream notice (quota, maintenance, or an error
        // page), never a completion: throwing lets the caller fall back instead of
        // showing that notice to the user as if it were the answer.
        parsed = undefined;
      }
      if (parsed === undefined) {
        throw new Error('Built-in live provider returned an unsupported completion body.');
      }
      onFrame?.(parsed);
      // A tool-call-only completion carries no text; the caller decides.
      const text = extractStreamText(parsed);
      if (text) yield text;
      return;
    }

    // Flush a final frame that arrived without a trailing newline.
    const tail = buffer.trim();
    if (tail.startsWith('data:')) {
      const payload = tail.slice(5).trim();
      if (payload && payload !== '[DONE]') {
        try {
          const finalFrame: unknown = JSON.parse(payload);
          onFrame?.(finalFrame);
          const text = extractStreamText(finalFrame);
          if (text) yield text;
        } catch {
          /* Ignore a truncated final frame. */
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/**
 * Built-in live streamer. Mirrors the OpenAI chat-completions contract against
 * the current Pollinations API (`POST /v1/chat/completions` on `gen.pollinations.ai`)
 * with a per-chunk idle watchdog (with extra time for the first chunk), a total
 * time ceiling, and a hard output cap, so a stalled or runaway upstream can
 * never block Kavora: the caller falls back to the local ReAct synthesizer.
 * HTTP 429/502/503 responses are retried once before the first token is emitted.
 * The model id comes from server-side catalogue discovery (cached, validated),
 * and the request authenticates with the server-only `POLLINATIONS_API_KEY`.
 */
export async function* streamBuiltInFreeProvider(
  messages: Message[],
  systemPrompt: string,
  signal?: AbortSignal,
  options: {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    headers?: HeadersInit;
    firstChunkMs?: number;
    noRetry?: boolean;
    /**
     * Total time this attempt may spend waiting out capacity (HTTP 429) before
     * the busy response is surfaced. Defaults to `capacityRetryBudgetMs()`
     * (env `KAVORA_CAPACITY_RETRY_BUDGET_MS`); `noRetry` callers default to 0
     * unless this is set explicitly. 0 disables capacity waiting.
     */
    capacityRetryBudgetMs?: number;
    reasoningEffort?: 'low' | 'medium' | 'high';
    requireReasoning?: boolean;
    /** Prefer a reasoning-capable general model without requiring Think mode. */
    preferReasoning?: boolean;
    structuredOutput?: boolean;
    /** Select a catalogue model that advertises image input. */
    requireVision?: boolean;
    onFinish?: (reason: 'length' | 'stop' | 'other') => void;
    /** Read-only functions the model may call. Sent only to a tool-capable model. */
    tools?: readonly ProviderToolDefinition[];
    requireTools?: boolean;
    /** Receives the tool calls a completed response asked for (never partial ones). */
    onToolCall?: (calls: ProviderToolCall[]) => void;
  } = {},
): AsyncGenerator<string> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('No fetch implementation is available.');
  const requireReasoning = options.requireReasoning === true || options.reasoningEffort === 'high';
  // Capability-aware discovery never returns an ordinary model for a required
  // reasoning turn, including cached and in-flight catalogue results.
  const discovered = await resolveBuiltInLiveModelEntry({
    fetchImpl,
    requireReasoning,
    preferReasoning: options.preferReasoning ?? options.reasoningEffort === 'high',
    requireVision: options.requireVision === true,
    requireTools: options.requireTools,
  });
  const model = discovered.id;
  const reasoningEffort = requireReasoning
    ? (options.reasoningEffort ?? 'high')
    : options.reasoningEffort;
  if (reasoningEffort && !discovered.supportsReasoningEffort) throw new ReasoningUnavailableError();
  // `high` additionally needs the documented, model-specific effort level; the
  // parameter merely being honored does not prove a particular level.
  if (reasoningEffort === 'high' && !discovered.supportsHighEffort) {
    throw new ReasoningUnavailableError();
  }
  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  const system = systemPrompt.trim();
  const turns = messages.filter(
    (message) => message.role !== 'system' && message.content.trim().length > 0,
  );
  // `timeoutMs` overrides the per-chunk idle window (not the total ceiling).
  // Every turn gets exactly the requested first-chunk window (floored at 1s):
  // there is no 60-second step-timeout floor, so a hung lane surfaces quickly
  // and the engine can fail over instead of stalling the whole message.
  const builtInFirstChunkMs = Math.max(
    1_000,
    options.firstChunkMs ?? STREAM_FIRST_CHUNK_TIMEOUT_MS,
  );
  const watchdog = createStreamWatchdog(
    signal,
    Math.max(options.timeoutMs ?? STREAM_IDLE_TIMEOUT_MS, STREAM_STEP_TIMEOUT_MS),
    STREAM_TOTAL_CEILING_MS,
    builtInFirstChunkMs,
  );
  // Tools are only proposed to a model whose live catalogue entry advertises
  // function calling; anything else keeps the previous tool-free request.
  const tools = options.tools?.length && discovered.supportsTools ? options.tools : undefined;
  const wantStructuredJson = Boolean(options.structuredOutput && !tools);
  const capacityRetry: CapacityRetry = {
    budgetMs: effectiveCapacityBudgetMs(options),
    onWait: watchdog.poke,
  };
  const send = (withTools: boolean, withJsonFormat: boolean): Promise<Response> =>
    fetchUpstreamWithRetry(
      fetchImpl,
      BUILT_IN_LIVE_ENDPOINT,
      {
        method: 'POST',
        // The server-only bearer token is applied after outboundHeaders so an
        // inbound credential can never replace or accompany it upstream.
        headers: { ...outboundHeaders(options.headers), ...builtInLiveAuthHeaders() },
        body: JSON.stringify({
          model,
          messages: openAiWireMessages([
            ...(system ? [{ role: 'system' as const, content: system }] : []),
            ...turns,
          ]),
          stream: true,
          ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
          ...(withJsonFormat ? { response_format: { type: 'json_object' } } : {}),
          ...(withTools && tools ? { tools: openAiTools(tools), tool_choice: 'auto' } : {}),
        }),
        signal: watchdog.signal,
        redirect: 'error',
        cache: 'no-store',
        credentials: 'omit',
      },
      !options.noRetry,
      undefined,
      capacityRetry,
    );
  try {
    let response = await send(true, wantStructuredJson);
    if (
      tools &&
      !options.requireTools &&
      !response.ok &&
      isToolUnsupportedStatus(response.status)
    ) {
      // The upstream rejected the tools field: degrade to the tool-free request.
      await response.body?.cancel().catch(() => undefined);
      response = await send(false, wantStructuredJson);
    }
    if (wantStructuredJson && !response.ok && isToolUnsupportedStatus(response.status)) {
      await response.body?.cancel().catch(() => undefined);
      response = await send(false, false);
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Built-in live provider unavailable (HTTP ${response.status}).`);
    }
    const toolCalls = new ProviderToolCallBuffer();
    let emitted = 0;
    let truncated = false;
    for await (const text of iterateCompletionStream(
      response.body,
      watchdog.poke,
      options.onFinish,
      (event) => toolCalls.push('openai', event),
    )) {
      emitted += text.length;
      if (emitted > BUILT_IN_LIVE_MAX_CHARACTERS) {
        options.onFinish?.('length');
        truncated = true;
        break;
      }
      yield text;
    }
    // A response cut short by the output cap can hold a half-written call,
    // which is never reported.
    const hasToolCalls = !truncated && toolCalls.size > 0;
    if (hasToolCalls) options.onToolCall?.(toolCalls.drain());
    if (emitted === 0 && !hasToolCalls) {
      throw new Error('Built-in live provider returned no text.');
    }
  } finally {
    watchdog.cancel();
  }
}

async function openRouterModelVerifiesHighReasoning(
  connection: Connection,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  try {
    const response = await fetchImpl(`${providers.openrouter.base}/models`, {
      method: 'GET',
      headers: { ...auth(connection), Accept: 'application/json' },
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(5_000)])
        : AbortSignal.timeout(5_000),
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return false;
    }
    const payload: unknown = await response.json();
    if (typeof payload !== 'object' || payload === null) return false;
    const data = (payload as { data?: unknown }).data;
    if (!Array.isArray(data)) return false;
    const model = data.find(
      (item) =>
        typeof item === 'object' &&
        item !== null &&
        (item as { id?: unknown }).id === connection.model,
    ) as Record<string, unknown> | undefined;
    if (!model || typeof model.reasoning !== 'object' || model.reasoning === null) return false;
    const efforts = stringList((model.reasoning as Record<string, unknown>).supported_efforts);
    return efforts?.includes('high') === true;
  } catch {
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    return false;
  }
}

function auth({ provider, apiKey }: Connection): Record<string, string> {
  if (provider === 'anthropic')
    return {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    };
  if (provider === 'gemini') return { 'x-goog-api-key': apiKey };
  return { Authorization: `Bearer ${apiKey}` };
}

export async function verifyConnection(
  connection: Connection,
  signal?: AbortSignal,
): Promise<Verification> {
  const { provider, model } = connection;
  const start = performance.now();
  let valid = false;
  let message = 'The provider could not be reached. Check network access and browser CORS support.';
  try {
    // OpenRouter's key endpoint and Groq's catalog authenticate without generating tokens.
    const path =
      provider === 'openrouter'
        ? '/key'
        : provider === 'groq'
          ? '/models'
          : `/models/${encodeURIComponent(model)}`;
    const response = await fetch(`${providers[provider].base}${path}`, {
      headers: auth(connection),
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(8000)])
        : AbortSignal.timeout(8000),
    });
    valid = response.ok;
    message = valid
      ? provider === 'openrouter' || provider === 'groq'
        ? 'Connection verified; model access was not tested.'
        : 'Connection and model verified.'
      : `Provider rejected verification (HTTP ${response.status}).`;
    await response.body?.cancel();
  } catch {
    /* Never expose upstream errors or credentials. */
  }
  return {
    valid,
    provider,
    mode: valid ? 'live-cloud' : 'local-fallback',
    latencyMs: Math.round(performance.now() - start),
    message,
  };
}

/** Token usage reported by the upstream provider itself (never estimated here). */
export interface ProviderUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

/**
 * Provider-neutral description of one function the model may call.
 *
 * `parameters` is a JSON Schema object. It is only ever *proposed* to a model:
 * the plugin runtime re-validates ownership, tool existence and arguments
 * before anything executes.
 */
export interface ProviderToolDefinition {
  name: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: readonly string[];
    additionalProperties?: boolean;
  };
}

/** One tool call reassembled from a provider stream. */
export interface ProviderToolCall {
  id: string;
  name: string;
  /** Raw JSON arguments string. Empty strings are normalized to `{}`. */
  arguments: string;
}

/** At most this many tool calls are collected from one response. */
export const MAX_PROVIDER_TOOL_CALLS = 8;
/** Argument fragments are capped so a hostile stream cannot grow unbounded. */
export const MAX_PROVIDER_TOOL_ARGUMENT_CHARS = 16_000;

interface PartialToolCall {
  id: string;
  name: string;
  arguments: string;
}

/**
 * Reassembles streamed tool-call fragments into complete calls.
 *
 * OpenAI-compatible lanes stream `delta.tool_calls[]` fragments keyed by
 * `index`, Anthropic streams a `tool_use` content block whose JSON arrives in
 * `input_json_delta` pieces, and Gemini returns whole `functionCall` parts.
 */
export class ProviderToolCallBuffer {
  private readonly calls = new Map<string, PartialToolCall>();
  private readonly order: string[] = [];

  get size(): number {
    return this.calls.size;
  }

  private slot(key: string, seed: Partial<PartialToolCall>): void {
    let call = this.calls.get(key);
    if (!call) {
      if (this.calls.size >= MAX_PROVIDER_TOOL_CALLS) return;
      call = { id: '', name: '', arguments: '' };
      this.calls.set(key, call);
      this.order.push(key);
    }
    if (seed.id && !call.id) call.id = seed.id;
    if (seed.name && !call.name) call.name = seed.name;
    if (seed.arguments) {
      call.arguments = (call.arguments + seed.arguments).slice(0, MAX_PROVIDER_TOOL_ARGUMENT_CHARS);
    }
  }

  push(provider: Provider, event: unknown): void {
    if (typeof event !== 'object' || event === null) return;
    const frame = event as {
      type?: unknown;
      index?: unknown;
      content_block?: { type?: unknown; id?: unknown; name?: unknown; input?: unknown };
      delta?: { type?: unknown; partial_json?: unknown };
      candidates?: Array<{
        content?: { parts?: Array<{ functionCall?: { name?: unknown; args?: unknown } }> };
      }>;
      choices?: Array<{
        delta?: { tool_calls?: unknown };
        message?: { tool_calls?: unknown };
      }>;
    };

    if (provider === 'anthropic') {
      if (frame.type === 'content_block_start' && frame.content_block?.type === 'tool_use') {
        const block = frame.content_block;
        if (typeof block.name !== 'string' || !block.name) return;
        const input =
          block.input && typeof block.input === 'object' && Object.keys(block.input).length > 0
            ? JSON.stringify(block.input)
            : '';
        this.slot(`block:${String(frame.index ?? this.calls.size)}`, {
          id: typeof block.id === 'string' ? block.id : '',
          name: block.name,
          arguments: input,
        });
        return;
      }
      if (
        frame.type === 'content_block_delta' &&
        frame.delta?.type === 'input_json_delta' &&
        typeof frame.delta.partial_json === 'string'
      ) {
        const key = `block:${String(frame.index)}`;
        if (this.calls.has(key)) this.slot(key, { arguments: frame.delta.partial_json });
      }
      return;
    }

    if (provider === 'gemini') {
      const parts = frame.candidates?.[0]?.content?.parts;
      if (!Array.isArray(parts)) return;
      for (const part of parts) {
        const call = part?.functionCall;
        if (!call || typeof call.name !== 'string' || !call.name) continue;
        const args = call.args && typeof call.args === 'object' ? JSON.stringify(call.args) : '{}';
        this.slot(`part:${this.calls.size}`, { name: call.name, arguments: args });
      }
      return;
    }

    const choice = frame.choices?.[0];
    for (const list of [choice?.delta?.tool_calls, choice?.message?.tool_calls]) {
      if (!Array.isArray(list)) continue;
      list.forEach((entry: unknown, position: number) => {
        if (typeof entry !== 'object' || entry === null) return;
        const record = entry as {
          index?: unknown;
          id?: unknown;
          function?: { name?: unknown; arguments?: unknown };
        };
        const name = typeof record.function?.name === 'string' ? record.function.name : '';
        const args =
          typeof record.function?.arguments === 'string' ? record.function.arguments : '';
        const id = typeof record.id === 'string' ? record.id : '';
        if (!name && !args && !id) return;
        const key = `call:${typeof record.index === 'number' ? record.index : position}`;
        this.slot(key, { id, name, arguments: args });
      });
    }
  }

  /** Complete calls in arrival order. The buffer is emptied. */
  drain(): ProviderToolCall[] {
    const out: ProviderToolCall[] = [];
    for (const key of this.order) {
      const call = this.calls.get(key);
      if (!call?.name) continue;
      out.push({
        id: call.id || `call_${out.length + 1}`,
        name: call.name,
        arguments: call.arguments.trim() || '{}',
      });
    }
    this.calls.clear();
    this.order.length = 0;
    return out;
  }
}

/** OpenAI-compatible `tools` array (OpenAI, Groq, OpenRouter, built-in lane). */
export function openAiTools(tools: readonly ProviderToolDefinition[]): object[] {
  return tools.map((tool) => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }));
}

/** Anthropic `tools` array (optionally marking the final tool with ephemeral prompt caching). */
export function anthropicTools(
  tools: readonly ProviderToolDefinition[],
  cacheLast = false,
): object[] {
  return tools.map((tool, index) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.parameters,
    ...(cacheLast && index === tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
  }));
}

/** Deterministic FNV-1a 32-bit hash for non-secret static prompt prefix cache keys. */
function computeStaticPromptCacheKey(prefix: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < prefix.length; i += 1) {
    hash ^= prefix.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `kavora-prefix-${hash.toString(16).padStart(8, '0')}`;
}

/**
 * Fields Gemini's `Schema` proto accepts. `additionalProperties` and `default`
 * are absent from it, and an unknown field is rejected with HTTP 400, so they
 * are dropped here rather than at the call site.
 */
const GEMINI_SCHEMA_KEYS: ReadonlySet<string> = new Set([
  'type',
  'description',
  'enum',
  'minLength',
  'maxLength',
  'pattern',
  'minimum',
  'maximum',
  'items',
  'minItems',
  'maxItems',
  'properties',
  'required',
]);

function geminiSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(geminiSchema);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!GEMINI_SCHEMA_KEYS.has(key)) continue;
    out[key] =
      key === 'properties' && entry && typeof entry === 'object'
        ? Object.fromEntries(
            Object.entries(entry as Record<string, unknown>).map(([name, schema]) => [
              name,
              geminiSchema(schema),
            ]),
          )
        : geminiSchema(entry);
  }
  return out;
}

/** Gemini `tools` array with function declarations. */
export function geminiTools(tools: readonly ProviderToolDefinition[]): object[] {
  return [
    {
      functionDeclarations: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: geminiSchema(tool.parameters),
      })),
    },
  ];
}

/** Statuses that mean "this lane rejected the tools field", not "the request was bad". */
function isToolUnsupportedStatus(status: number): boolean {
  return status === 400 || status === 404 || status === 422;
}

function withoutTools(body: object): object {
  return Object.fromEntries(
    Object.entries(body as Record<string, unknown>).filter(
      ([key]) => key !== 'tools' && key !== 'tool_choice',
    ),
  );
}

function withoutStructuredOutput(body: object): object {
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (key === 'response_format' || key === 'prompt_cache_key') continue;
    if (key === 'generationConfig' && value && typeof value === 'object') {
      const cfg = { ...(value as Record<string, unknown>) };
      delete cfg.responseMimeType;
      delete cfg.responseSchema;
      next[key] = cfg;
      continue;
    }
    next[key] = value;
  }
  return next;
}

export interface ProviderStreamOptions {
  /** Output cap sent upstream (`max_tokens` / `max_output_tokens` / `maxOutputTokens`). */
  maxOutputTokens?: number;
  temperature?: number;
  /** Receives usage figures exactly as the provider reports them, possibly in parts. */
  onUsage?: (usage: ProviderUsage) => void;
  /** Receives `length` when the provider stopped because of the output cap. */
  onFinish?: (reason: 'length' | 'stop' | 'other') => void;
  fetchImpl?: typeof fetch;
  modelId?: import('@/lib/ai/types').ModelId;
  extendedThinking?: boolean;
  /** Enforce strict JSON `{"thought","answer"}` structured output on final synthesis. */
  structuredOutput?: boolean;
  thinkingLevel?: 'minimal' | 'low' | 'high';
  firstChunkMs?: number;
  /** Absolute first-answer deadline shared across retries; raw SSE pings cannot extend it. */
  firstVisibleDeadline?: number;
  noRetry?: boolean;
  /**
   * Total time this attempt may spend waiting out capacity (HTTP 429) before
   * the busy response is surfaced. Defaults to `capacityRetryBudgetMs()` (env
   * `KAVORA_CAPACITY_RETRY_BUDGET_MS`, 60 s); `noRetry` callers default to 0
   * (fail fast) unless this is set explicitly. 0 disables capacity waiting.
   */
  capacityRetryBudgetMs?: number;
  /** Read-only functions the model may call this turn. Omitted when empty. */
  tools?: readonly ProviderToolDefinition[];
  /** Do not silently retry a tool-dependent turn without its functions. */
  requireTools?: boolean;
  /** Receives the tool calls a completed response asked for (never partial ones). */
  onToolCall?: (calls: ProviderToolCall[]) => void;
}

/**
 * Raised when the upstream answers with a non-2xx status before streaming starts.
 * Carries only the numeric status: the upstream body may echo request content.
 */
export class ProviderHttpError extends Error {
  readonly status: number;
  /**
   * The gateway's documented machine identifier (`error.code`, e.g.
   * `model_not_found`, `insufficient_user_quota`) when the error envelope
   * carried one. Only this whitelisted identifier is kept — never the
   * upstream message or body — so the "typed error carries only the status"
   * privacy invariant holds for everything human-readable.
   */
  readonly errorCode?: string;
  /** The envelope's `error.metadata.reason` (e.g. `err_free_prompt_cap`). */
  readonly errorReason?: string;

  constructor(status: number, errorCode?: string, errorReason?: string) {
    super(`Provider stream unavailable (HTTP ${status}).`);
    this.name = 'ProviderHttpError';
    this.status = status;
    if (errorCode) this.errorCode = errorCode;
    if (errorReason) this.errorReason = errorReason;
  }
}

/** Normalize an envelope identifier to a short machine token, or drop it. */
function machineToken(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().slice(0, 64);
  return /^[a-z0-9_.:-]+$/i.test(normalized) ? normalized : undefined;
}

/**
 * Read only `error.code` and `error.metadata.reason` from a failed response's
 * documented envelope (`{"error":{"message","type","code","metadata":{...}}}`).
 * Every human-readable string is discarded so it can never leak into a typed
 * error or a user-visible card.
 */
async function readProviderErrorEnvelope(
  response: Response,
): Promise<{ code?: string; reason?: string }> {
  try {
    const body: unknown = await response.json();
    const error = (body as { error?: unknown } | null)?.error;
    if (typeof error !== 'object' || error === null) return {};
    const record = error as { code?: unknown; metadata?: unknown };
    const metadata =
      typeof record.metadata === 'object' && record.metadata !== null
        ? (record.metadata as { reason?: unknown })
        : undefined;
    return {
      code: machineToken(record.code),
      reason: machineToken(metadata?.reason),
    };
  } catch {
    return {};
  }
}

/**
 * Same-family free tiers OrcaRouter serves at $0: a `-free` id carries the
 * same weights as the paid model it shadows (docs.orcarouter.ai/routing/free-models),
 * and calling one never touches the workspace wallet. Used to keep a pinned
 * GLM turn answering when the paid model is out of credits. The free lineup
 * rotates (GET /api/free-package/public); an id that leaves the lineup fails
 * closed with the gateway's `model_not_found` and that is surfaced honestly.
 */
const FREE_TIER_TWINS: Readonly<Record<string, { model: string; display: string }>> = {
  'z-ai/glm-5.3': { model: 'z-ai/glm-5.3-flash-free', display: 'GLM 5.3 Flash (free tier)' },
  'z-ai/glm-5.4': { model: 'z-ai/glm-5.3-flash-free', display: 'GLM 5.3 Flash (free tier)' },
};

/** The free-tier twin of a gateway model, when the gateway publishes one. */
export function freeTierTwin(model: string): { model: string; display: string } | undefined {
  return FREE_TIER_TWINS[model];
}

/** Credential-free classification of one upstream failure, for structured logs. */
export interface ProviderFailureDescription {
  /** `http` = non-2xx response, `timeout` = watchdog fired, `network` = fetch threw. */
  kind:
    | 'http'
    | 'timeout'
    | 'aborted'
    | 'reasoning_unavailable'
    | 'vision_unsupported'
    | 'network'
    | 'error';
  /** Upstream status when the provider answered at all. */
  status?: number;
  /** Error class name only; upstream messages may echo request content. */
  name: string;
}

/**
 * Describe why a provider lane failed using fixed, credential-free fields.
 *
 * Upstream error bodies and messages never reach this shape: a provider can echo
 * the request (or a key fragment) in its error text, so only the status code and
 * the error class are safe to log. This is the value the chat route and the
 * engine write to their `provider lane failed` diagnostics.
 */
export function describeProviderFailure(error: unknown): ProviderFailureDescription {
  if (!(error instanceof Error)) return { kind: 'error', name: typeof error };
  if (error instanceof ProviderHttpError) {
    return { kind: 'http', status: error.status, name: error.name };
  }
  if (error instanceof ReasoningUnavailableError) {
    return { kind: 'reasoning_unavailable', name: error.name };
  }
  if (error instanceof VisionUnsupportedError) {
    return { kind: 'vision_unsupported', name: error.name };
  }
  if (error.name === 'TimeoutError') return { kind: 'timeout', name: error.name };
  if (error.name === 'AbortError') return { kind: 'aborted', name: error.name };
  // A bare fetch rejection (DNS failure, TLS reset, blocked host) is a TypeError.
  if (error instanceof TypeError) return { kind: 'network', name: error.name };
  return { kind: 'error', name: error.name };
}

/** Loose shape of upstream stream frames; every field is optional and validated before use. */
interface UpstreamFrame {
  type?: string;
  message?: { usage?: { input_tokens?: unknown } };
  usage?: {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    total_tokens?: unknown;
    output_tokens?: unknown;
  };
  usageMetadata?: {
    promptTokenCount?: unknown;
    candidatesTokenCount?: unknown;
    totalTokenCount?: unknown;
  };
  delta?: { stop_reason?: unknown };
  choices?: Array<{ finish_reason?: unknown }>;
  candidates?: Array<{ finishReason?: unknown }>;
}

const finiteCount = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

/** Read usage from one parsed frame, using each provider's documented field names. */
export function extractProviderUsage(
  provider: Provider,
  event: unknown,
): ProviderUsage | undefined {
  if (typeof event !== 'object' || event === null) return undefined;
  const frame = event as UpstreamFrame;
  if (provider === 'anthropic') {
    if (frame.type === 'message_start') {
      const promptTokens = finiteCount(frame.message?.usage?.input_tokens);
      return promptTokens === undefined ? undefined : { promptTokens };
    }
    if (frame.type === 'message_delta') {
      const completionTokens = finiteCount(frame.usage?.output_tokens);
      return completionTokens === undefined ? undefined : { completionTokens };
    }
    return undefined;
  }
  if (provider === 'gemini') {
    const meta = frame.usageMetadata;
    if (!meta) return undefined;
    const usage: ProviderUsage = {
      promptTokens: finiteCount(meta.promptTokenCount),
      completionTokens: finiteCount(meta.candidatesTokenCount),
      totalTokens: finiteCount(meta.totalTokenCount),
    };
    return usage.promptTokens === undefined &&
      usage.completionTokens === undefined &&
      usage.totalTokens === undefined
      ? undefined
      : usage;
  }
  const usage = frame.usage;
  if (!usage || typeof usage !== 'object') return undefined;
  const result: ProviderUsage = {
    promptTokens: finiteCount(usage.prompt_tokens),
    completionTokens: finiteCount(usage.completion_tokens),
    totalTokens: finiteCount(usage.total_tokens),
  };
  return result.promptTokens === undefined &&
    result.completionTokens === undefined &&
    result.totalTokens === undefined
    ? undefined
    : result;
}

/** Normalize each provider's stop reason to `length`, `stop`, or `other`. */
export function extractFinishReason(
  provider: Provider,
  event: unknown,
): 'length' | 'stop' | 'other' | undefined {
  if (typeof event !== 'object' || event === null) return undefined;
  const frame = event as UpstreamFrame;
  let raw: unknown;
  if (provider === 'anthropic') {
    if (frame.type === 'message_delta') raw = frame.delta?.stop_reason;
  } else if (provider === 'gemini') {
    raw = frame.candidates?.[0]?.finishReason;
  } else {
    raw = frame.choices?.[0]?.finish_reason;
  }
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  const lower = raw.toLowerCase();
  if (lower === 'length' || lower === 'max_tokens') return 'length';
  if (lower === 'stop' || lower === 'end_turn' || lower === 'stop_sequence') return 'stop';
  return 'other';
}

/** Bound selected-model startup independently of upstream heartbeats and retry waits. */
export async function* streamProvider(
  connection: Connection,
  messages: Message[],
  signal?: AbortSignal,
  options: ProviderStreamOptions = {},
): AsyncGenerator<string> {
  if (options.firstVisibleDeadline === undefined) {
    yield* streamProviderAttempt(connection, messages, signal, options);
    return;
  }
  const remaining = options.firstVisibleDeadline - Date.now();
  if (remaining <= 0) {
    throw new DOMException('The selected model did not start answering in time.', 'TimeoutError');
  }
  const deadline = new AbortController();
  const combined = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  const timer = setTimeout(() => {
    deadline.abort(new DOMException('The selected model did not start answering in time.', 'TimeoutError'));
  }, remaining);
  try {
    for await (const chunk of streamProviderAttempt(connection, messages, combined, {
      ...options,
      onToolCall: (calls) => {
        if (calls.length > 0) clearTimeout(timer);
        options.onToolCall?.(calls);
      },
    })) {
      if (chunk.trim()) clearTimeout(timer);
      yield chunk;
    }
  } finally {
    clearTimeout(timer);
  }
}

async function* streamProviderAttempt(
  connection: Connection,
  messages: Message[],
  signal?: AbortSignal,
  options: ProviderStreamOptions = {},
): AsyncGenerator<string> {
  const { provider, model } = connection;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  // Photo turns only ever reach a provider/model pair whose image input is
  // documented. A text-only fallback would answer about photos it never saw.
  if (
    messages.some((message) => message.images?.length) &&
    !supportsDocumentedVision(provider, model)
  ) {
    throw new VisionUnsupportedError();
  }
  const system = messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n');
  const turns = messages.filter((m) => m.role !== 'system');
  const maxOutputTokens = options.maxOutputTokens;
  const temperature = options.temperature;
  const sampling = temperature === undefined || options.extendedThinking ? {} : { temperature };
  const reasoningFields = options.extendedThinking
    ? reasoningRequestFields(provider, model)
    : undefined;
  if (options.extendedThinking && !reasoningFields) throw new ReasoningUnavailableError();
  if (
    options.extendedThinking &&
    provider === 'openrouter' &&
    !(await openRouterModelVerifiesHighReasoning(connection, fetchImpl, signal))
  ) {
    throw new ReasoningUnavailableError();
  }
  const tools = options.tools?.length ? options.tools : undefined;
  const observeResponse =
    provider === 'gemini' ? observeGeminiErrorResponse(connection, messages) : undefined;
  const useStructuredJson = Boolean(options.structuredOutput && !tools);
  const anthropicPromptCaching = Boolean(
    provider === 'anthropic' && options.extendedThinking && (system || tools),
  );
  const staticCacheSeed =
    options.extendedThinking && (system || tools)
      ? `${model}:${system}:${tools ? JSON.stringify(tools.map((t) => t.name)) : ''}`
      : '';
  const openAiCacheFields =
    staticCacheSeed && (provider === 'openai' || provider === 'openrouter')
      ? { prompt_cache_key: computeStaticPromptCacheKey(staticCacheSeed) }
      : {};
  let path = '/chat/completions';
  let body: object = {
    model,
    messages: openAiWireMessages(messages),
    stream: true,
    ...(maxOutputTokens === undefined ? {} : { max_tokens: maxOutputTokens }),
    ...sampling,
    ...reasoningFields,
    ...openAiCacheFields,
    ...(useStructuredJson ? { response_format: { type: 'json_object' } } : {}),
    ...(tools ? { tools: openAiTools(tools), tool_choice: 'auto' } : {}),
  };
  if (provider === 'anthropic') {
    path = '/messages';
    body = {
      model,
      messages: anthropicWireMessages(turns),
      ...(system
        ? {
            system: anthropicPromptCaching
              ? [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }]
              : system,
          }
        : {}),
      stream: true,
      // Anthropic requires an explicit output cap; 4096 is the historical default.
      max_tokens: maxOutputTokens ?? 4096,
      ...sampling,
      ...reasoningFields,
      ...(tools ? { tools: anthropicTools(tools, anthropicPromptCaching) } : {}),
    };
  } else if (provider === 'gemini') {
    path = `/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
    const requestedThinkingLevel =
      options.thinkingLevel ??
      (options.modelId === 'kavora-pro' || options.extendedThinking ? 'high' : 'low');
    // Gemini 3.8 documents that `minimal` is rejected. The router's minimal
    // speed hint therefore uses the lowest supported explicit level instead.
    const thinkingLevel = requestedThinkingLevel === 'minimal' ? 'low' : requestedThinkingLevel;
    body = {
      contents: turns.map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: geminiParts(m),
      })),
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      generationConfig: {
        maxOutputTokens:
          thinkingLevel === 'high'
            ? Math.max(8192, maxOutputTokens ?? 0)
            : Math.max(2048, maxOutputTokens ?? 0),
        ...(reasoningFields ?? { thinkingConfig: { thinkingLevel } }),
        ...(useStructuredJson
          ? {
              responseMimeType: 'application/json',
              responseSchema: {
                type: 'OBJECT',
                properties: {
                  thought: { type: 'STRING' },
                  answer: { type: 'STRING' },
                },
                required: ['thought', 'answer'],
              },
            }
          : {}),
      },
      ...(tools ? { tools: geminiTools(tools) } : {}),
    };
  }
  // Every turn (thinking or not) gets exactly the requested first-chunk window,
  // floored at 1s. The old 60s step-timeout floor kept a hung lane alive long
  // enough to show the user a timeout error; gaps after the first chunk still
  // use the 60s idle window below.
  const effectiveFirstChunkMs = Math.max(
    1_000,
    options.firstChunkMs ?? STREAM_FIRST_CHUNK_TIMEOUT_MS,
  );
  const watchdog = createStreamWatchdog(
    signal,
    STREAM_IDLE_TIMEOUT_MS,
    STREAM_TOTAL_CEILING_MS,
    effectiveFirstChunkMs,
  );
  const capacityRetry: CapacityRetry = {
    budgetMs: effectiveCapacityBudgetMs(options),
    onWait: watchdog.poke,
  };
  try {
    const extraHeaders: Record<string, string> = {
      ...(anthropicPromptCaching ? { 'anthropic-beta': 'prompt-caching-2024-07-31' } : {}),
      ...(provider === 'openrouter'
        ? {
            'HTTP-Referer':
              process.env.KAVORA_APP_BASE_URL?.trim() ||
              process.env.NEXT_PUBLIC_SITE_URL?.trim() ||
              (process.env.VERCEL_URL
                ? `https://${process.env.VERCEL_URL}`
                : 'http://localhost:3000'),
            'X-Title': 'Kavora',
          }
        : {}),
    };
    const makeRequest = (requestBody: object) => ({
      method: 'POST',
      headers: { ...auth(connection), ...extraHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody),
      signal: watchdog.signal,
      redirect: 'error' as const,
      cache: 'no-store' as const,
      credentials: 'omit' as const,
    });
    let response = await fetchUpstreamWithRetry(
      fetchImpl,
      `${providers[provider].base}${path}`,
      makeRequest(body),
      !options.noRetry,
      observeResponse,
      capacityRetry,
    );
    if (
      tools &&
      !options.requireTools &&
      !response.ok &&
      isToolUnsupportedStatus(response.status)
    ) {
      // The provider (or a proxy in front of it) rejected the tools field:
      // degrade to the previous tool-free request instead of failing the turn.
      await response.body?.cancel().catch(() => undefined);
      response = await fetchUpstreamWithRetry(
        fetchImpl,
        `${providers[provider].base}${path}`,
        makeRequest(withoutTools(body)),
        !options.noRetry,
        observeResponse,
        capacityRetry,
      );
    }
    if (
      (useStructuredJson || Object.keys(openAiCacheFields).length > 0) &&
      !response.ok &&
      isToolUnsupportedStatus(response.status)
    ) {
      // Degrade cleanly if an upstream rejects `response_format` alongside reasoning.
      await response.body?.cancel().catch(() => undefined);
      response = await fetchUpstreamWithRetry(
        fetchImpl,
        `${providers[provider].base}${path}`,
        makeRequest(
          withoutStructuredOutput(tools && !options.requireTools ? withoutTools(body) : body),
        ),
        !options.noRetry,
        observeResponse,
        capacityRetry,
      );
    }
    if (
      provider === 'gemini' &&
      !options.extendedThinking &&
      response.status === 400 &&
      'generationConfig' in body &&
      typeof body.generationConfig === 'object' &&
      body.generationConfig !== null &&
      'thinkingConfig' in body.generationConfig
    ) {
      await response.body?.cancel();
      const generationConfig = { ...body.generationConfig } as Record<string, unknown>;
      delete generationConfig.thinkingConfig;
      response = await fetchUpstreamWithRetry(
        fetchImpl,
        `${providers[provider].base}${path}`,
        makeRequest({ ...body, generationConfig }),
        !options.noRetry,
        observeResponse,
        capacityRetry,
      );
    }
    if (!response.ok || !response.body) {
      const envelope = await readProviderErrorEnvelope(response);
      await response.body?.cancel().catch(() => undefined);
      throw new ProviderHttpError(response.status, envelope.code, envelope.reason);
    }
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    const toolCalls = new ProviderToolCallBuffer();
    let buffer = '';
    let data: string[] = [];
    let completed = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          completed = true;
          break;
        }
        watchdog.poke();
        buffer += value;
        let newline: number;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).replace(/\r$/, '');
          buffer = buffer.slice(newline + 1);
          if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
          if (line || !data.length) continue;
          const payload = data.join('\n');
          data = [];
          if (payload === '[DONE]') {
            completed = true;
            return;
          }
          const event = JSON.parse(payload);
          if (event.error || event.type === 'error')
            throw new Error('Provider interrupted the stream.');
          toolCalls.push(provider, event);
          const usage = extractProviderUsage(provider, event);
          if (usage) options.onUsage?.(usage);
          const finish = extractFinishReason(provider, event);
          if (finish) options.onFinish?.(finish);
          const text =
            provider === 'gemini'
              ? event.candidates?.[0]?.content?.parts
                  ?.map((part: { text?: string; thought?: boolean }) =>
                    part.thought ? '' : (part.text ?? ''),
                  )
                  .join('')
              : provider === 'anthropic'
                ? event.delta?.text
                : event.choices?.[0]?.delta?.content;
          if (typeof text === 'string' && text) yield text;
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
      // Only a response that finished cleanly can be acted on: a partial call
      // from an aborted or interrupted stream is never reported.
      if (completed && toolCalls.size > 0) options.onToolCall?.(toolCalls.drain());
    }
  } finally {
    watchdog.cancel();
  }
}
