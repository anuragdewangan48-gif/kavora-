import { DEFAULT_MODEL_ID, MODELS } from '@/lib/models';
import type { ModelOption } from '@/types/workspace';

/** Display adapter for legacy surfaces; provider routing uses the central registry. */
export const models: ModelOption[] = MODELS.map((model) => ({
  id: model.id,
  name: model.label,
  badge: model.badge,
  description: `${model.provider} · ${model.category}`,
}));

export { DEFAULT_MODEL_ID };
