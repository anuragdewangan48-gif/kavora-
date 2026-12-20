export type ModelProvider = 'google' | 'groq' | 'openrouter' | 'tokenrouter';
export type ModelCategory = 'Flagship & Reasoning' | 'Ultra-Fast Daily' | 'Coding & Open-Weight';

export interface ModelDefinition {
  id: string;
  apiModelId: string;
  label: string;
  provider: ModelProvider;
  category: ModelCategory;
  badge: string;
  /** Documented reasoning support for this exact provider/upstream pair. */
  supportsThinking: boolean;
  /** Documented image input support for this exact provider/upstream pair. */
  supportsVision: boolean;
  contextWindow: number;
  logo: string;
}

const FLAGSHIP: ModelCategory = 'Flagship & Reasoning';
const DAILY: ModelCategory = 'Ultra-Fast Daily';
const CODING: ModelCategory = 'Coding & Open-Weight';

/**
 * The picker catalog is a list of exact provider/upstream pairs. These flags
 * describe documented capabilities, not a claim that a deployment credential
 * can currently use the lane; availability is checked separately at request
 * time. Unknown/BYOK models do not inherit these flags.
 *
 * `tokenrouter` is Kavora's OpenAI-compatible model gateway: OrcaRouter
 * (`https://api.orcarouter.ai/v1`). Every gateway entry below uses a model id
 * that OrcaRouter actually serves — `z-ai/glm-5.3`, `z-ai/glm-5.4`,
 * `openai/gpt-5.1`, `openai/gpt-5-nano`, `qwen/qwen3.8-max` and
 * `google/gemma-4-26b-a4b-it` — so one server credential serves them all and no
 * selection can end in a 404 for an id the gateway does not know. The Gemini and
 * Groq entries keep their native vendor because those are the model ids the
 * vendor endpoints accept. GLM 5.3 is the only gateway model with a verified
 * reasoning-effort contract here; the other gateway entries fail Deep Reasoning
 * closed rather than inherit its request fields.
 */
export const MODELS = [
  { id: 'glm-5.3', logo: 'zai', apiModelId: 'z-ai/glm-5.3', label: 'GLM 5.3', provider: 'tokenrouter', category: FLAGSHIP, badge: 'Reasoning', supportsThinking: true, supportsVision: false, contextWindow: 1_000_000 },
  { id: 'gpt-5.1', logo: 'openai', apiModelId: 'openai/gpt-5.1', label: 'GPT-5.1', provider: 'tokenrouter', category: FLAGSHIP, badge: 'Frontier', supportsThinking: false, supportsVision: false, contextWindow: 400_000 },
  { id: 'gpt-oss-120b', logo: 'openai', apiModelId: 'openai/gpt-oss-120b', label: 'GPT-OSS 120B', provider: 'groq', category: FLAGSHIP, badge: 'Reasoning', supportsThinking: true, supportsVision: false, contextWindow: 131_072 },
  { id: 'gemini-3.8-flash', logo: 'gemini', apiModelId: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', provider: 'google', category: FLAGSHIP, badge: 'Default', supportsThinking: true, supportsVision: true, contextWindow: 1_048_576 },
  { id: 'glm-5.4', logo: 'zai', apiModelId: 'z-ai/glm-5.4', label: 'GLM 5.4', provider: 'tokenrouter', category: FLAGSHIP, badge: 'Vision', supportsThinking: false, supportsVision: true, contextWindow: 1_048_576 },
  { id: 'gpt-oss-20b', logo: 'openai', apiModelId: 'openai/gpt-oss-20b', label: 'GPT-OSS 20B', provider: 'groq', category: DAILY, badge: '1000 t/s', supportsThinking: true, supportsVision: false, contextWindow: 131_072 },
  { id: 'gemini-3.6-flash', logo: 'gemini', apiModelId: 'gemini-3.6-flash', label: 'Gemini 3.6 Flash', provider: 'google', category: DAILY, badge: 'Fast', supportsThinking: true, supportsVision: true, contextWindow: 1_048_576 },
  { id: 'gemini-3.5-flash-lite', logo: 'gemini', apiModelId: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite', provider: 'google', category: DAILY, badge: 'Lite', supportsThinking: true, supportsVision: true, contextWindow: 1_048_576 },
  { id: 'gpt-5-nano', logo: 'openai', apiModelId: 'openai/gpt-5-nano', label: 'GPT-5 Nano', provider: 'tokenrouter', category: DAILY, badge: 'Fast', supportsThinking: false, supportsVision: false, contextWindow: 400_000 },
  { id: 'qwen-3.8-27b', logo: 'qwen', apiModelId: 'qwen/qwen3.8-27b', label: 'Qwen 3.8 27B', provider: 'groq', category: CODING, badge: 'Coding', supportsThinking: true, supportsVision: true, contextWindow: 131_072 },
  { id: 'qwen-3.8-max', logo: 'qwen', apiModelId: 'qwen/qwen3.8-max', label: 'Qwen3.8 Max', provider: 'tokenrouter', category: CODING, badge: 'Agentic', supportsThinking: false, supportsVision: false, contextWindow: 1_048_576 },
  { id: 'gemma-4-26b', logo: 'gemma', apiModelId: 'google/gemma-4-26b-a4b-it', label: 'Gemma 4 26B A4B', provider: 'tokenrouter', category: CODING, badge: 'Open', supportsThinking: false, supportsVision: false, contextWindow: 262_144 },
  { id: 'llama-3.3-70b', logo: 'meta', apiModelId: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B', provider: 'groq', category: CODING, badge: 'Versatile', supportsThinking: false, supportsVision: false, contextWindow: 131_072 },
  { id: 'orca-auto-free', logo: 'kavora', apiModelId: 'orcarouter/free', label: 'Auto Free Router', provider: 'tokenrouter', category: CODING, badge: 'Auto', supportsThinking: false, supportsVision: false, contextWindow: 131_072 },
] as const satisfies readonly ModelDefinition[];

export type ModelId = (typeof MODELS)[number]['id'];
/** Fallback used only when a caller asks for catalog display metadata. */
export const DEFAULT_MODEL_ID: ModelId = 'gemini-3.8-flash';
export const MODEL_CATEGORIES: readonly ModelCategory[] = [FLAGSHIP, DAILY, CODING];

/** Automatic product profiles are deliberately not entries in MODELS. */
export const AUTOMATIC_MODEL_IDS = ['kavora', 'kavora-pro', 'kavora-light'] as const;
export type AutomaticModelId = (typeof AUTOMATIC_MODEL_IDS)[number];
export const DEFAULT_AUTOMATIC_MODEL_ID: AutomaticModelId = 'kavora';
export const MODEL_ID_ALIASES: Record<string, AutomaticModelId> = {
  pro: 'kavora-pro',
  light: 'kavora-light',
};

export function isAutomaticModelId(id: string): id is AutomaticModelId {
  return (AUTOMATIC_MODEL_IDS as readonly string[]).includes(id);
}

export function isExplicitCatalogModelId(id: string): boolean {
  return MODELS.some((model) => model.id === id);
}

/** Normalize only known IDs/aliases; retired IDs intentionally return undefined. */
export function normalizeModelSelectionId(value: string): string | undefined {
  const id = value.trim();
  if (isExplicitCatalogModelId(id) || isAutomaticModelId(id)) return id;
  return Object.hasOwn(MODEL_ID_ALIASES, id) ? MODEL_ID_ALIASES[id] : undefined;
}

export function isModelSelectionAvailable(id: string): boolean {
  return normalizeModelSelectionId(id) !== undefined;
}

export interface ModelSelection {
  modelId: string;
  /** Server-derived: true only when the caller explicitly named a picker model. */
  pinSelectedModel?: boolean;
}

/**
 * Return the exact picker model when this turn must not fail over.
 *
 * Direct engine callers predate the explicit flag, so a registry model is
 * pinned unless validation explicitly marks the request as automatic. Legacy
 * Kavora profiles are never pinned and keep their automatic routing behavior.
 */
export function getPinnedModel(selection: ModelSelection): ModelDefinition | undefined {
  const selected = MODELS.find((model) => model.id === selection.modelId);
  if (!selected || selection.pinSelectedModel === false) return undefined;
  return selected;
}

export function getModel(id: string | undefined): ModelDefinition {
  return MODELS.find((model) => model.id === id) ?? MODELS.find((model) => model.id === DEFAULT_MODEL_ID)!;
}
