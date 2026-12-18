export type ModelProvider = 'google' | 'groq' | 'openrouter';
export type ModelCategory = 'Flagship & Reasoning' | 'Ultra-Fast Daily' | 'Coding & Open-Weight';

export interface ModelDefinition {
  id: string;
  apiModelId: string;
  label: string;
  provider: ModelProvider;
  category: ModelCategory;
  badge: string;
  supportsThinking: boolean;
  contextWindow: number;
  logo: string;
}

const FLAGSHIP: ModelCategory = 'Flagship & Reasoning';
const DAILY: ModelCategory = 'Ultra-Fast Daily';
const CODING: ModelCategory = 'Coding & Open-Weight';

export const MODELS = [
  { id: 'glm-5.3', logo: 'zai', apiModelId: 'z-ai/glm-5.3:free', label: 'GLM 5.3', provider: 'openrouter', category: FLAGSHIP, badge: 'Reasoning', supportsThinking: true, contextWindow: 200_000 },
  { id: 'nemotron-3-ultra', logo: 'nvidia', apiModelId: 'nvidia/nemotron-3-ultra-550b-a55b:free', label: 'Nemotron 3 Ultra 550B', provider: 'openrouter', category: FLAGSHIP, badge: '550B', supportsThinking: true, contextWindow: 1_000_000 },
  { id: 'gpt-oss-120b', logo: 'openai', apiModelId: 'openai/gpt-oss-120b', label: 'GPT-OSS 120B', provider: 'groq', category: FLAGSHIP, badge: 'Reasoning', supportsThinking: true, contextWindow: 131_072 },
  { id: 'gemini-3.8-flash', logo: 'gemini', apiModelId: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', provider: 'google', category: FLAGSHIP, badge: 'Default', supportsThinking: true, contextWindow: 1_000_000 },
  { id: 'nemotron-3.5-super-vl', logo: 'nvidia', apiModelId: 'nvidia/nemotron-3.5-super-vl:free', label: 'Nemotron 3.5 Super VL', provider: 'openrouter', category: FLAGSHIP, badge: 'Vision', supportsThinking: false, contextWindow: 131_072 },
  { id: 'gpt-oss-20b', logo: 'openai', apiModelId: 'openai/gpt-oss-20b', label: 'GPT-OSS 20B', provider: 'groq', category: DAILY, badge: '1000 t/s', supportsThinking: false, contextWindow: 131_072 },
  { id: 'gemini-3.6-flash', logo: 'gemini', apiModelId: 'gemini-3.6-flash', label: 'Gemini 3.6 Flash', provider: 'google', category: DAILY, badge: 'Fast', supportsThinking: false, contextWindow: 1_000_000 },
  { id: 'gemini-3.5-flash', logo: 'gemini', apiModelId: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash', provider: 'google', category: DAILY, badge: 'Fast', supportsThinking: false, contextWindow: 1_000_000 },
  { id: 'gemini-3.5-flash-lite', logo: 'gemini', apiModelId: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite', provider: 'google', category: DAILY, badge: 'Lite', supportsThinking: false, contextWindow: 1_000_000 },
  { id: 'nemotron-3.5-lightning', logo: 'nvidia', apiModelId: 'nvidia/nemotron-3.5-lightning:free', label: 'Nemotron 3.5 Lightning', provider: 'openrouter', category: DAILY, badge: '1M Ctx', supportsThinking: false, contextWindow: 1_000_000 },
  { id: 'qwen-3.8-27b', logo: 'qwen', apiModelId: 'qwen/qwen3.8-27b', label: 'Qwen 3.8 27B', provider: 'groq', category: CODING, badge: 'Coding', supportsThinking: true, contextWindow: 131_072 },
  { id: 'flint-1.1', logo: 'openrouter', apiModelId: 'recursive/flint-v1.1:free', label: 'Flint 1.1', provider: 'openrouter', category: CODING, badge: 'Coding', supportsThinking: false, contextWindow: 131_072 },
  { id: 'gemma-4-31b', logo: 'gemma', apiModelId: 'google/gemma-4-31b-it:free', label: 'Gemma 4 31B', provider: 'openrouter', category: CODING, badge: 'Open', supportsThinking: false, contextWindow: 131_072 },
  { id: 'llama-3.3-70b', logo: 'meta', apiModelId: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B', provider: 'groq', category: CODING, badge: 'Versatile', supportsThinking: false, contextWindow: 131_072 },
  { id: 'openrouter-auto-free', logo: 'openrouter', apiModelId: 'openrouter/free', label: 'Auto Free Router', provider: 'openrouter', category: CODING, badge: 'Auto', supportsThinking: false, contextWindow: 131_072 },
] as const satisfies readonly ModelDefinition[];

export type ModelId = (typeof MODELS)[number]['id'];
export const DEFAULT_MODEL_ID: ModelId = 'gemini-3.8-flash';
export const MODEL_CATEGORIES: readonly ModelCategory[] = [FLAGSHIP, DAILY, CODING];
export function getModel(id: string | undefined): ModelDefinition {
  return MODELS.find((model) => model.id === id) ?? MODELS.find((model) => model.id === DEFAULT_MODEL_ID)!;
}
