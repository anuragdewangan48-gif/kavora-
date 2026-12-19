import { DEFAULT_MODEL_ID, MODELS } from '@/lib/models';
import type { ModelOption } from '@/types/workspace';

/** Automatic product profiles; these never identify an exact upstream model. */
export const automaticModels: ModelOption[] = [
  {
    id: 'kavora',
    name: 'Kavora',
    badge: 'Auto',
    description: 'Fast everyday answers · automatic failover',
  },
  {
    id: 'kavora-pro',
    name: 'Kavora Pro',
    badge: 'Auto',
    description: 'Deeper reasoning · automatic failover',
  },
  {
    id: 'kavora-light',
    name: 'Kavora Light',
    badge: 'Auto',
    description: 'Lowest latency · automatic failover',
  },
];

/**
 * Display adapter for the model surfaces. Only the exact registry models are
 * listed: the retired automatic profiles stay out of every picker so the list
 * never advertises several "Auto" rows.
 */
export const models: ModelOption[] = MODELS.map((model) => ({
  id: model.id,
  name: model.label,
  badge: model.badge,
  description: `${model.provider} · ${model.category}`,
}));

export { DEFAULT_MODEL_ID };
