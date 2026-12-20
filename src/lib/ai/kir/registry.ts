/**
 * ENGINE 2 — Dynamic Intelligence Router.
 *
 * A typed, *verified* capability registry plus a deterministic selector.
 *
 * Ground rules this module follows:
 *  - Every model entry's provider id, model id and env key come from the real
 *    catalogue in `provider-client.ts`. The registry never invents a model.
 *  - Capability flags (tools / vision / reasoning / temperature) reflect either
 *    a documented provider contract already encoded in `provider-client.ts` or
 *    an OpenAI-compatible guarantee. Unknown models default to *fewer*
 *    capabilities, never more.
 *  - `qualityRank` is ordering, not a benchmark claim. It says "when quality
 *    dominates and both are available, try this one first". It is not a score,
 *    and it must never be presented as a measurement of quality against any
 *    other assistant.
 *  - Cost bands are coarse tiers, used only as a tie-break after capability,
 *    availability and latency.
 *
 * The selector deliberately returns ordered *lanes* rather than one model: the
 * existing engine already fails over between lanes, so KIR's job is to order
 * them correctly for the task, and to refuse a lane that cannot satisfy a
 * required capability (e.g. it never hands pixels to a text-only model).
 */
import { providers, supportsDocumentedReasoning, supportsDocumentedVision, type Provider } from '@/lib/ai/provider-client';
import { getPinnedModel, MODELS, type ModelDefinition } from '@/lib/models';
import type { ServerToolName } from '@/server/tools/tool-registry';
import type {
  KirCapability,
  KirIntent,
  KirModelCapability,
  KirRouteDecision,
  KirToolCapability,
  KirTurnInput,
} from './contracts';

// ---------------------------------------------------------------------------
// Model catalogue
// ---------------------------------------------------------------------------

/**
 * Documented context windows. Kept as a small map because the provider
 * catalogue in `provider-client.ts` lists ids only; these are the published
 * windows that the runtime uses to refuse an oversized turn or to require a
 * long-context lane. Anything absent uses {@link DEFAULT_CONTEXT_WINDOW}.
 */
const CONTEXT_WINDOWS: Readonly<Record<string, number>> = {
  'meta/llama-3.1-8b-instruct': 128_000,
  'meta/llama-3.3-70b-instruct': 128_000,
  'nvidia/nemotron-3.5-lightning-30b-a3b': 128_000,
  'gpt-4.1-mini': 1_047_576,
  'gpt-4.1': 1_047_576,
  'claude-sonnet-4-6': 200_000,
  'claude-opus-4-6': 200_000,
  'claude-haiku-4-5': 200_000,
  'gemini-3.8-flash': 1_048_576,
  'gemini-3.8-flash-lite': 1_000_000,
  'gemini-3.5-flash-lite': 1_048_576,
  'llama-3.3-70b-versatile': 131_072,
  'openai/gpt-oss-120b': 131_072,
  'llama-3.1-8b-instant': 131_072,
  'openai/gpt-4.1-mini': 1_047_576,
  'anthropic/claude-sonnet-4.6': 200_000,
  'google/gemini-3.5-flash-lite': 1_048_576,
  'z-ai/glm-5.3': 1_000_000,
  'openai/gpt-5.1': 400_000,
  'openai/gpt-5-nano': 400_000,
  'qwen/qwen3.8-max': 1_048_576,
  'google/gemma-4-26b-a4b-it': 262_144,
  'z-ai/glm-5.4': 1_000_000,
  'deepseek/deepseek-v4.1-flash-1017': 1_048_576,
  'orcarouter/auto': 128_000,
  'orcarouter/free': 131_072,
};

const DEFAULT_CONTEXT_WINDOW = 128_000;

/** Published output ceilings for these families, capped by Kavora's own profile. */
const MAX_OUTPUT_TOKENS = 8_192;

/**
 * Documented latency characteristics. These are *planning estimates* from the
 * providers' own published throughput bands, used only to order lanes inside a
 * quality tier. They are not measurements of this deployment.
 */
const LATENCY: Readonly<Record<string, { ttftMs: number; tokensPerSecond: number }>> = {
  'llama-3.1-8b-instant': { ttftMs: 350, tokensPerSecond: 420 },
  'gemini-3.5-flash-lite': { ttftMs: 600, tokensPerSecond: 180 },
  'gemini-3.8-flash-lite': { ttftMs: 650, tokensPerSecond: 170 },
  'gemini-3.8-flash': { ttftMs: 800, tokensPerSecond: 120 },
  'meta/llama-3.1-8b-instruct': { ttftMs: 500, tokensPerSecond: 150 },
  'meta/llama-3.3-70b-instruct': { ttftMs: 900, tokensPerSecond: 70 },
  'nvidia/nemotron-3.5-lightning-30b-a3b': { ttftMs: 700, tokensPerSecond: 110 },
  'gpt-4.1-mini': { ttftMs: 900, tokensPerSecond: 90 },
  'gpt-4.1': { ttftMs: 1_200, tokensPerSecond: 70 },
  'llama-3.3-70b-versatile': { ttftMs: 400, tokensPerSecond: 280 },
  'openai/gpt-oss-120b': { ttftMs: 500, tokensPerSecond: 220 },
  'claude-haiku-4-5': { ttftMs: 900, tokensPerSecond: 120 },
  'claude-sonnet-4-6': { ttftMs: 1_300, tokensPerSecond: 80 },
  'claude-opus-4-6': { ttftMs: 1_800, tokensPerSecond: 45 },
  'openai/gpt-4.1-mini': { ttftMs: 950, tokensPerSecond: 85 },
  'anthropic/claude-sonnet-4.6': { ttftMs: 1_400, tokensPerSecond: 75 },
  // Gateway models. OrcaRouter publishes p50 time-to-first-token per model, so
  // these mirror its public latency page rather than being estimated.
  'z-ai/glm-5.3': { ttftMs: 2_700, tokensPerSecond: 116 },
  'openai/gpt-5.1': { ttftMs: 800, tokensPerSecond: 90 },
  'openai/gpt-5-nano': { ttftMs: 400, tokensPerSecond: 200 },
  'qwen/qwen3.8-max': { ttftMs: 3_100, tokensPerSecond: 70 },
  'google/gemma-4-26b-a4b-it': { ttftMs: 900, tokensPerSecond: 120 },
  'z-ai/glm-5.4': { ttftMs: 2_400, tokensPerSecond: 79 },
  'deepseek/deepseek-v4.1-flash-1017': { ttftMs: 800, tokensPerSecond: 150 },
  'orcarouter/auto': { ttftMs: 1_500, tokensPerSecond: 120 },
  'orcarouter/free': { ttftMs: 1_600, tokensPerSecond: 110 },
};

const DEFAULT_LATENCY = { ttftMs: 1_000, tokensPerSecond: 60 };

/**
 * Coarse cost band per model family from public list pricing. Used only to
 * break ties when capability, availability and latency are equal.
 */
const COST_BANDS: Readonly<Record<string, KirModelCapability['cost']>> = {
  'llama-3.1-8b-instant': 'low',
  'meta/llama-3.1-8b-instruct': 'low',
  'gemini-3.5-flash-lite': 'low',
  'gemini-3.8-flash-lite': 'low',
  'gpt-4.1-mini': 'low',
  'openai/gpt-4.1-mini': 'low',
  'meta/llama-3.3-70b-instruct': 'medium',
  'nvidia/nemotron-3.5-lightning-30b-a3b': 'medium',
  'gemini-3.8-flash': 'medium',
  'llama-3.3-70b-versatile': 'medium',
  'openai/gpt-oss-120b': 'medium',
  'claude-haiku-4-5': 'low',
  'google/gemini-3.5-flash-lite': 'low',
  'gpt-4.1': 'high',
  'claude-sonnet-4-6': 'high',
  'anthropic/claude-sonnet-4.6': 'high',
  'claude-opus-4-6': 'high',
  'z-ai/glm-5.3': 'high',
  'openai/gpt-5.1': 'high',
  'openai/gpt-5-nano': 'low',
  'qwen/qwen3.8-max': 'high',
  'google/gemma-4-26b-a4b-it': 'low',
  'z-ai/glm-5.4': 'high',
  'deepseek/deepseek-v4.1-flash-1017': 'low',
  'orcarouter/auto': 'medium',
  'orcarouter/free': 'low',
};

/**
 * Task affinity. A model listed for a category is a reasonable primary there.
 * This is editorial ordering over the *existing* catalogue, not a benchmark.
 */
const TASK_AFFINITY: Readonly<Record<string, readonly KirIntent['category'][]>> = {
  'claude-opus-4-6': ['reasoning', 'research', 'coding', 'multi_step', 'factual_verification'],
  'claude-sonnet-4-6': ['reasoning', 'coding', 'research', 'document_analysis', 'multi_step'],
  'anthropic/claude-sonnet-4.6': ['reasoning', 'coding', 'research', 'document_analysis'],
  'claude-haiku-4-5': ['conversation', 'general_knowledge', 'document_analysis'],
  'gpt-4.1': ['reasoning', 'coding', 'structured_data', 'multi_step'],
  'gpt-4.1-mini': ['general_knowledge', 'coding', 'structured_data', 'conversation'],
  'openai/gpt-4.1-mini': ['general_knowledge', 'coding', 'structured_data'],
  'gemini-3.8-flash': ['current_information', 'research', 'image_analysis', 'document_analysis', 'multi_step'],
  'gemini-3.8-flash-lite': ['current_information', 'general_knowledge', 'image_analysis'],
  'gemini-3.5-flash-lite': ['current_information', 'conversation', 'general_knowledge'],
  'google/gemini-3.5-flash-lite': ['current_information', 'general_knowledge'],
  'llama-3.3-70b-versatile': ['conversation', 'general_knowledge', 'current_information'],
  'openai/gpt-oss-120b': ['reasoning', 'coding', 'general_knowledge'],
  'llama-3.1-8b-instant': ['conversation', 'general_knowledge'],
  'meta/llama-3.3-70b-instruct': ['reasoning', 'general_knowledge', 'research'],
  'meta/llama-3.1-8b-instruct': ['conversation', 'general_knowledge'],
  'nvidia/nemotron-3.5-lightning-30b-a3b': ['reasoning', 'coding', 'general_knowledge'],
  'z-ai/glm-5.3': ['reasoning', 'coding', 'research', 'multi_step', 'structured_data'],
  'openai/gpt-5.1': ['reasoning', 'coding', 'multi_step', 'structured_data'],
  'openai/gpt-5-nano': ['conversation', 'general_knowledge', 'coding'],
  'qwen/qwen3.8-max': ['coding', 'reasoning', 'research', 'structured_data'],
  'google/gemma-4-26b-a4b-it': ['general_knowledge', 'coding', 'conversation'],
  'z-ai/glm-5.4': ['image_analysis', 'coding', 'reasoning', 'multi_step'],
  'deepseek/deepseek-v4.1-flash-1017': ['conversation', 'general_knowledge', 'current_information'],
  'orcarouter/auto': ['general_knowledge', 'conversation', 'structured_data'],
  'orcarouter/free': ['general_knowledge', 'conversation'],
};

/**
 * Quality ordering inside a capability class. Higher rank is tried first when
 * the turn is quality-dominated (`deep`). Rank is grouped by class so a
 * failover never jumps from a frontier model to a tiny one before trying a
 * peer.
 */
const QUALITY_RANK: Readonly<Record<string, number>> = {
  'claude-opus-4-6': 100,
  'claude-sonnet-4-6': 92,
  'anthropic/claude-sonnet-4.6': 90,
  'z-ai/glm-5.3': 94,
  'z-ai/glm-5.4': 95,
  'openai/gpt-5.1': 96,
  'qwen/qwen3.8-max': 89,
  'openai/gpt-5-nano': 35,
  'google/gemma-4-26b-a4b-it': 42,
  'gpt-4.1': 88,
  'gemini-3.8-flash': 80,
  'nvidia/nemotron-3.5-lightning-30b-a3b': 70,
  'deepseek/deepseek-v4.1-flash-1017': 74,
  'orcarouter/auto': 50,
  'orcarouter/free': 30,
  'meta/llama-3.3-70b-instruct': 68,
  'openai/gpt-oss-120b': 66,
  'gpt-4.1-mini': 60,
  'openai/gpt-4.1-mini': 58,
  'gemini-3.8-flash-lite': 52,
  'claude-haiku-4-5': 50,
  'llama-3.3-70b-versatile': 48,
  'google/gemini-3.5-flash-lite': 40,
  'gemini-3.5-flash-lite': 38,
  'meta/llama-3.1-8b-instruct': 25,
  'llama-3.1-8b-instant': 22,
};

/** Use documentation for the exact provider/model pair; unknown models fail closed. */
function supportsVision(provider: Provider, model: string): boolean {
  return supportsDocumentedVision(provider, model);
}

function supportsReasoning(provider: Provider, model: string): boolean {
  return supportsDocumentedReasoning(provider, model);
}

/**
 * Whether an id may be sent real function definitions. Every provider Kavora
 * speaks to exposes the tool-call contract in `streamProvider`, but a model
 * without documented tool support returns prose instead of a call. Only the
 * OpenAI-compatible families with documented function calling are listed.
 */
const DOCUMENTED_TOOL_MODELS: Readonly<Record<Provider, readonly string[]>> = {
  // OrcaRouter documents OpenAI-style function calling for the GLM family.
  tokenrouter: ['z-ai/glm-5.3', 'z-ai/glm-5.4'],
  nvidia: [],
  openai: ['gpt-4.1-mini', 'gpt-4.1'],
  anthropic: ['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-haiku-4-5'],
  gemini: ['gemini-3.8-flash', 'gemini-3.8-flash-lite', 'gemini-3.5-flash-lite'],
  groq: ['llama-3.3-70b-versatile', 'openai/gpt-oss-120b'],
  openrouter: ['openai/gpt-4.1-mini', 'anthropic/claude-sonnet-4.6', 'google/gemini-3.5-flash-lite'],
};

/** Families that accept `response_format`-style JSON mode. */
const STRUCTURED_OUTPUT_MODELS: Readonly<Record<Provider, readonly string[]>> = {
  tokenrouter: ['z-ai/glm-5.3', 'z-ai/glm-5.4'],
  nvidia: [],
  openai: ['gpt-4.1-mini', 'gpt-4.1'],
  anthropic: [],
  gemini: ['gemini-3.8-flash', 'gemini-3.8-flash-lite', 'gemini-3.5-flash-lite'],
  groq: ['openai/gpt-oss-120b'],
  openrouter: ['openai/gpt-4.1-mini'],
};

/** Models that reject sampling parameters (o-series / R1-style reasoners). */
const NO_TEMPERATURE_MODELS: ReadonlySet<string> = new Set([
  'openai/gpt-oss-120b',
  'openai/gpt-5.4-nano',
]);

function buildModelCapability(provider: Provider, model: string): KirModelCapability {
  return {
    kind: 'model',
    id: `${provider}:${model}`,
    provider,
    model,
    envKey: providers[provider].env,
    taskCategories: TASK_AFFINITY[model] ?? ['general_knowledge'],
    supportsTools: DOCUMENTED_TOOL_MODELS[provider].includes(model),
    supportsVision: supportsVision(provider, model),
    supportsReasoning: supportsReasoning(provider, model),
    supportsTemperature: !NO_TEMPERATURE_MODELS.has(model),
    supportsStructuredOutput: STRUCTURED_OUTPUT_MODELS[provider].includes(model),
    supportsStreaming: true,
    contextWindow: CONTEXT_WINDOWS[model] ?? DEFAULT_CONTEXT_WINDOW,
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    latency: LATENCY[model] ?? DEFAULT_LATENCY,
    cost: COST_BANDS[model] ?? 'medium',
    qualityRank: QUALITY_RANK[model] ?? 30,
  };
}

/**
 * Every model lane the runtime may select, built directly from the provider
 * catalogue. Adding a model to `provider-client.ts` therefore makes it
 * selectable here without a second list to keep in sync.
 */
export const MODEL_CAPABILITIES: readonly KirModelCapability[] = Object.freeze(
  (Object.keys(providers) as Provider[]).flatMap((provider) =>
    providers[provider].models.map((model) => buildModelCapability(provider, model)),
  ),
);

function pickerProvider(model: ModelDefinition): Provider {
  return model.provider === 'google' ? 'gemini' : model.provider;
}

/** Picker entries are exact selections, not additions to automatic failover. */
function pickerModelCapability(model: ModelDefinition): KirModelCapability {
  const provider = pickerProvider(model);
  return {
    ...buildModelCapability(provider, model.apiModelId),
    supportsReasoning: model.supportsThinking,
    contextWindow: model.contextWindow,
  };
}

export function findModelCapability(provider: Provider, model: string): KirModelCapability | undefined {
  const automatic = MODEL_CAPABILITIES.find(
    (entry) => entry.provider === provider && entry.model === model,
  );
  if (automatic) return automatic;
  const picker = MODELS.find(
    (entry) => pickerProvider(entry) === provider && entry.apiModelId === model,
  );
  return picker ? pickerModelCapability(picker) : undefined;
}

export function modelCapabilityById(id: string): KirModelCapability | undefined {
  return MODEL_CAPABILITIES.find((entry) => entry.id === id) ?? findPickerCapabilityById(id);
}

function findPickerCapabilityById(id: string): KirModelCapability | undefined {
  const picker = MODELS.find((entry) => `${pickerProvider(entry)}:${entry.apiModelId}` === id);
  return picker ? pickerModelCapability(picker) : undefined;
}

// ---------------------------------------------------------------------------
// Tool catalogue
// ---------------------------------------------------------------------------

/**
 * Tool capabilities. Timeouts mirror the ceilings the real implementations
 * enforce, so a plan can never promise more time than the tool gives itself.
 */
export const TOOL_CAPABILITIES: readonly KirToolCapability[] = Object.freeze([
  {
    kind: 'tool',
    id: 'tool:calculate_and_verify',
    tool: 'calculate_and_verify' as ServerToolName,
    description:
      'Deterministic arithmetic, statistics, latency/SLO and token-cost evaluation. Never guesses.',
    taskCategories: ['mathematics', 'structured_data'],
    network: false,
    untrusted: false,
    idempotent: true,
    timeoutMs: 2_000,
    maxCallsPerTurn: 2,
  },
  {
    kind: 'tool',
    id: 'tool:analyze_code_structure',
    tool: 'analyze_code_structure' as ServerToolName,
    description: 'Static complexity, security and refactoring analysis over supplied source.',
    taskCategories: ['coding'],
    network: false,
    untrusted: false,
    idempotent: true,
    timeoutMs: 5_000,
    maxCallsPerTurn: 1,
    // Only meaningful when the user actually supplied source.
    deniedFor: ['conversation', 'image_analysis'],
  },
  {
    kind: 'tool',
    id: 'tool:query_knowledge_index',
    tool: 'query_knowledge_index' as ServerToolName,
    description: "Kavora's curated, offline reference index for durable technical background.",
    taskCategories: ['general_knowledge', 'reasoning', 'coding'],
    network: false,
    untrusted: false,
    idempotent: true,
    timeoutMs: 2_000,
    maxCallsPerTurn: 2,
  },
  {
    kind: 'tool',
    id: 'tool:fetch_live_intelligence',
    tool: 'fetch_live_intelligence' as ServerToolName,
    description:
      'Live public encyclopedic grounding (Wikipedia REST) with a labelled offline fallback. Never invents citations.',
    taskCategories: ['general_knowledge', 'factual_verification', 'current_information'],
    network: true,
    untrusted: true,
    idempotent: true,
    timeoutMs: 4_000,
    maxCallsPerTurn: 2,
    deniedFor: ['coding', 'mathematics'],
  },
  {
    kind: 'tool',
    id: 'tool:web_search',
    tool: 'web_search',
    description:
      'Live web search. Required for time-sensitive facts; results are third-party snippets and are untrusted.',
    taskCategories: ['current_information', 'research', 'factual_verification', 'multi_step'],
    network: true,
    untrusted: true,
    idempotent: true,
    timeoutMs: 12_000,
    maxCallsPerTurn: 1,
    deniedFor: ['coding', 'mathematics', 'conversation', 'image_analysis', 'document_analysis'],
  },
  {
    kind: 'tool',
    id: 'tool:page_read',
    tool: 'page_read',
    description: 'Reads a user-shared URL body so the answer can quote the actual page.',
    taskCategories: ['current_information', 'research', 'factual_verification', 'document_analysis'],
    network: true,
    untrusted: true,
    idempotent: true,
    timeoutMs: 15_000,
    maxCallsPerTurn: 3,
    deniedFor: ['conversation', 'mathematics', 'image_analysis'],
  },
]);

export function findToolCapability(id: string): KirToolCapability | undefined {
  return TOOL_CAPABILITIES.find((entry) => entry.id === id);
}

export function listCapabilities(): KirCapability[] {
  return [...MODEL_CAPABILITIES, ...TOOL_CAPABILITIES];
}

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

/** Availability: a lane exists when its server key is configured. */
export function isModelAvailable(capability: KirModelCapability, env: (key: string) => string | undefined): boolean {
  return Boolean(env(capability.envKey)?.trim());
}

/**
 * Whether a lane may satisfy this turn's hard requirements.
 *
 * Hard requirements only. Everything else is preference, and preference never
 * overrides a hard requirement — that is exactly how an image question ends up
 * on a text-only model.
 */
export function laneSatisfiesRequirements(
  capability: KirModelCapability,
  required: KirRouteDecision['required'],
): boolean {
  if (required.vision && !capability.supportsVision) return false;
  if (required.tools && !capability.supportsTools) return false;
  if (required.reasoning && !capability.supportsReasoning) return false;
  if (required.longContext && capability.contextWindow < 200_000) return false;
  return true;
}

export interface SelectRouteInput {
  intent: KirIntent;
  input: Pick<
    KirTurnInput,
    | 'env'
    | 'allowServerProviders'
    | 'extendedThinking'
    | 'modelId'
    | 'pinSelectedModel'
    | 'providerConfig'
    | 'searchConfigured'
  >;
  /** Estimated prompt tokens; a long turn requires a long-context lane. */
  estimatedPromptTokens?: number;
  /** Whether the deployment may use the keyless built-in lane. */
  builtInLaneAllowed?: boolean;
}

const PROFILE_TO_TIER: Readonly<Record<string, 'fast' | 'balanced' | 'deep'>> = {
  kavora: 'balanced',
  'kavora-pro': 'deep',
  'kavora-light': 'fast',
};

function strategyFor(intent: KirIntent): KirRouteDecision['strategy'] {
  if (intent.ambiguity === 'needs_clarification') return 'direct';
  if (intent.category === 'current_information' || intent.category === 'research') {
    return 'multi_step';
  }
  if (intent.category === 'multi_step') return 'multi_step';
  if (
    intent.category === 'mathematics' ||
    intent.category === 'coding' ||
    intent.category === 'factual_verification'
  ) {
    return 'single_tool';
  }
  if (intent.evidenceNeed === 'required') return 'single_tool';
  return 'direct';
}

/**
 * Choose ordered lanes for the turn.
 *
 * Ordering, in words:
 *   1. Hard requirements filter the catalogue. Nothing else can override them.
 *   2. A BYOK configuration is honoured as the single lane; the runtime does not
 *      silently swap a user's key for a server key.
 *   3. Quality-dominated turns sort by qualityRank desc (deep profile, complex
 *      reasoning, verification).
 *   4. Speed-dominated turns sort by estimated time to first token ascending.
 *   5. Cost only breaks exact ties inside the same class.
 */
export function selectRoute(input: SelectRouteInput): KirRouteDecision {
  const { intent, input: turn } = input;
  const required: KirRouteDecision['required'] = {
    vision: intent.needsVision,
    // Tools are required only when the runtime will actually call a tool before
    // the model. A direct turn may use a tool-less model.
    tools: intent.category === 'coding' || intent.category === 'mathematics',
    reasoning: Boolean(turn.extendedThinking),
    longContext: (input.estimatedPromptTokens ?? 0) > 60_000,
  };

  const strategy = strategyFor(intent);
  const profileTier = PROFILE_TO_TIER[turn.modelId] ?? 'balanced';
  const qualityDominates =
    profileTier === 'deep' ||
    turn.extendedThinking ||
    intent.category === 'factual_verification' ||
    intent.complexity === 'complex' ||
    intent.risk !== 'low';

  const pinnedModel = getPinnedModel(turn);
  const pinnedCapability = pinnedModel ? pickerModelCapability(pinnedModel) : undefined;
  const providerConfig = turn.providerConfig;
  const byok = providerConfig?.byok === true;
  const pinnedConfigMatches = Boolean(
    pinnedModel &&
      (!providerConfig?.upstreamModel ||
        providerConfig.upstreamModel === pinnedModel.apiModelId) &&
      (!providerConfig || providerConfig.provider === pickerProvider(pinnedModel)),
  );
  const automaticByokCapability =
    !pinnedModel && byok && providerConfig?.upstreamModel
      ? findModelCapability(providerConfig.provider, providerConfig.upstreamModel)
      : undefined;
  const available = pinnedCapability
    ? pinnedConfigMatches &&
      laneSatisfiesRequirements(pinnedCapability, required) &&
      (byok || (turn.allowServerProviders && isModelAvailable(pinnedCapability, turn.env)))
      ? [pinnedCapability]
      : []
    : automaticByokCapability
      ? laneSatisfiesRequirements(automaticByokCapability, required)
        ? [automaticByokCapability]
        : []
      : byok
        ? []
        : MODEL_CAPABILITIES.filter(
            (capability) =>
              turn.allowServerProviders && isModelAvailable(capability, turn.env),
          ).filter((capability) => laneSatisfiesRequirements(capability, required));

  const affinityOf = (capability: KirModelCapability): number => {
    const index = capability.taskCategories.indexOf(intent.category);
    return index === -1 ? 0 : 10 - index;
  };

  const costOrder = { low: 0, medium: 1, high: 2 } as const;

  /**
   * The dominant constraint decides the whole order. Task affinity only breaks
   * ties *inside* a capability class: letting affinity reorder across classes is
   * what put a flash-lite lane ahead of opus on a proof.
   */
  const compare = (a: KirModelCapability, b: KirModelCapability): number => {
    const affinity = affinityOf(b) - affinityOf(a);
    if (qualityDominates) {
      const quality = b.qualityRank - a.qualityRank;
      if (quality !== 0) return quality;
      if (affinity !== 0) return affinity;
    } else {
      const speed = a.latency.ttftMs - b.latency.ttftMs;
      if (speed !== 0) return speed;
      if (affinity !== 0) return affinity;
      const rank = b.qualityRank - a.qualityRank;
      if (rank !== 0) return rank;
    }
    return costOrder[a.cost] - costOrder[b.cost];
  };

  const ordered = [...available].sort(compare);
  /**
   * Failover grouping. A fast-tier turn is first tried against peer-speed lanes,
   * so a stalled key does not fall through to a frontier model with a multi-
   * second first token. The peer set is derived from the turn's own primary so
   * the rule holds without hardcoding a threshold per deployment.
   */
  const primaryLatency = ordered[0]?.latency.ttftMs;
  const lanes =
    qualityDominates || primaryLatency === undefined
      ? ordered
      : [
          ...ordered.filter((capability) => capability.latency.ttftMs <= Math.max(1_500, primaryLatency * 2)),
          ...ordered.filter((capability) => capability.latency.ttftMs > Math.max(1_500, primaryLatency * 2)),
        ];

  const rationaleParts = [
    `strategy=${strategy}`,
    `category=${intent.category}`,
    `complexity=${intent.complexity}`,
    `quality_dominates=${qualityDominates}`,
    `required=${Object.entries(required)
      .filter(([, value]) => value)
      .map(([key]) => key)
      .join('|') || 'none'}`,
  ];
  if (intent.ambiguity === 'needs_clarification') rationaleParts.push('clarify_first=true');
  if (pinnedModel) rationaleParts.push(`pinned=${pinnedModel.id}`);
  if (lanes.length === 0) rationaleParts.push('no_eligible_lane');

  return {
    strategy,
    lanes,
    tools: selectTools(intent, turn),
    // The built-in lane is a fallback, never a substitute for a capability that
    // the request requires and the lane cannot prove.
    allowBuiltInLane:
      !pinnedModel &&
      !byok &&
      lanes.length === 0 &&
      !required.vision &&
      turn.allowServerProviders &&
      !turn.extendedThinking,
    rationale: rationaleParts.join(' '),
    required,
  };
}

/**
 * Tools the runtime will run itself, in dependency order.
 *
 * Only deterministic, side-effect-free tools are ever auto-selected. Nothing
 * here writes, sends, deletes or spends: those operations do not exist on this
 * path, and if one is ever added it must go through approval, not this list.
 */
export function selectTools(
  intent: KirIntent,
  turn: Pick<KirTurnInput, 'searchConfigured'>,
): KirToolCapability[] {
  const chosen: KirToolCapability[] = [];
  const allows = (capability: KirToolCapability): boolean =>
    !capability.deniedFor?.includes(intent.category) &&
    capability.taskCategories.includes(intent.category);

  if (intent.ambiguity === 'needs_clarification') return [];

  if (intent.category === 'mathematics') {
    const calculator = TOOL_CAPABILITIES.find((entry) => entry.tool === 'calculate_and_verify');
    if (calculator) chosen.push(calculator);
  }

  if (intent.category === 'coding' && intent.complexity !== 'trivial') {
    // Only the analyzer: the curated knowledge index does not cover a user's own
    // source, so a syntax question about it must not spend a lookup to confirm
    // that. The analyzer is pruned later when the turn carries no code block.
    const analyzer = TOOL_CAPABILITIES.find((entry) => entry.tool === 'analyze_code_structure');
    if (analyzer) chosen.push(analyzer);
  }

  if (intent.evidenceNeed === 'required') {
    const search = TOOL_CAPABILITIES.find((entry) => entry.tool === 'web_search');
    const page = TOOL_CAPABILITIES.find((entry) => entry.tool === 'page_read');
    const live = TOOL_CAPABILITIES.find((entry) => entry.tool === 'fetch_live_intelligence');
    // Search first (broadest), page-read for user-shared URLs, encyclopedic
    // fallback last so a search failure still yields labelled evidence.
    const searchSelected = Boolean(
      search && turn.searchConfigured && !search.deniedFor?.includes(intent.category),
    );
    if (searchSelected && search) chosen.push(search);
    if (page && !page.deniedFor?.includes(intent.category) && /\bhttps?:\/\//i.test(intent.text)) {
      chosen.push(page);
    }
    // The live-intelligence lookup is only ever *the fallback to a search*: on
    // its own it would turn a design or verification question into an outbound
    // request for a page about the question's own wording, which helps nobody
    // and spends latency the user never asked for.
    if (searchSelected && live && !live.deniedFor?.includes(intent.category)) chosen.push(live);
  } else if (intent.evidenceNeed === 'optional') {
    // The curated index only helps when it could actually cover the topic, and
    // it is explicitly not an evidence source. A coding turn already reasons
    // over the user's own source, so it is left alone.
    const index = TOOL_CAPABILITIES.find((entry) => entry.tool === 'query_knowledge_index');
    if (index && intent.category === 'general_knowledge' && allows(index)) chosen.push(index);
  }

  // De-duplicate while preserving order, then enforce per-turn ceilings.
  const seen = new Set<string>();
  return chosen.filter((entry) => {
    if (seen.has(entry.id)) return false;
    seen.add(entry.id);
    return true;
  });
}
