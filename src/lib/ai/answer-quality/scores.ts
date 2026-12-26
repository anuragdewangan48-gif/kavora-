/** Validation and aggregation helpers for measured model-quality scores. */
import type { KirTaskCategory } from '../kir/contracts';
import type { AnswerQualityAggregate, AnswerQualityReport } from './types';

export const ANSWER_QUALITY_SCORE_SCHEMA_VERSION = 1 as const;
export const MIN_ROUTING_SAMPLES = 3;
export const MIN_ROUTING_SUCCESS_RATE = 0.8;

export type MeasuredQualityCategory = KirTaskCategory | 'overall';

export interface MeasuredQualityScore {
  /** Exact KIR capability id, e.g. `anthropic:claude-sonnet-4-6`. */
  modelId: string;
  category: MeasuredQualityCategory;
  /** Mean answer-quality score on a 0–100 scale. */
  score: number;
  /** Total attempted cases, including failed generations. */
  samples: number;
  /** Fraction of attempted cases that produced a usable answer. */
  successRate: number;
  measuredAt?: string;
  method?: 'deterministic' | 'deterministic+judge';
}

export interface MeasuredQualityConfig {
  schemaVersion: typeof ANSWER_QUALITY_SCORE_SCHEMA_VERSION;
  scores: readonly MeasuredQualityScore[];
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function validCategory(value: unknown): value is MeasuredQualityCategory {
  if (value === 'overall') return true;
  return (
    typeof value === 'string' &&
    [
      'conversation',
      'general_knowledge',
      'factual_verification',
      'reasoning',
      'mathematics',
      'coding',
      'research',
      'current_information',
      'document_analysis',
      'image_analysis',
      'structured_data',
      'multi_step',
    ].includes(value)
  );
}

/**
 * Parse a measured-score payload without trusting its shape. Invalid entries are
 * ignored rather than being allowed to alter routing. The file contains only
 * aggregate numbers, never prompts, answers, provider keys or error bodies.
 */
export function parseMeasuredQualityScores(value: unknown): MeasuredQualityScore[] {
  if (typeof value !== 'object' || value === null) return [];
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== ANSWER_QUALITY_SCORE_SCHEMA_VERSION) return [];
  if (!Array.isArray(record.scores)) return [];
  const scores: MeasuredQualityScore[] = [];
  const seen = new Set<string>();
  for (const entry of record.scores) {
    if (typeof entry !== 'object' || entry === null) continue;
    const item = entry as Record<string, unknown>;
    if (
      typeof item.modelId !== 'string' ||
      item.modelId.trim().length === 0 ||
      !validCategory(item.category) ||
      !finiteNumber(item.score) ||
      item.score < 0 ||
      item.score > 100 ||
      !finiteNumber(item.samples) ||
      item.samples < 0 ||
      !finiteNumber(item.successRate) ||
      item.successRate < 0 ||
      item.successRate > 1
    ) {
      continue;
    }
    const key = JSON.stringify([item.modelId, item.category]);
    if (seen.has(key)) continue;
    seen.add(key);
    scores.push({
      modelId: item.modelId,
      category: item.category,
      score: Math.round(item.score * 10) / 10,
      samples: Math.floor(item.samples),
      successRate: item.successRate,
      ...(typeof item.measuredAt === 'string' ? { measuredAt: item.measuredAt } : {}),
      ...(item.method === 'deterministic' || item.method === 'deterministic+judge'
        ? { method: item.method }
        : {}),
    });
  }
  return scores;
}

/**
 * Convert a full benchmark report into the small payload consumed by routing.
 * Raw answers and prompts are intentionally excluded.
 */
export function routingScoresFromReport(report: AnswerQualityReport): MeasuredQualityScore[] {
  return report.aggregates.map((aggregate: AnswerQualityAggregate) => ({
    modelId: aggregate.modelId,
    category: aggregate.category,
    score: Math.round(aggregate.score * 10) / 10,
    samples: aggregate.samples,
    successRate: Math.round(aggregate.successRate * 1000) / 1000,
    measuredAt: report.generatedAt,
    method: aggregate.method,
  }));
}

export function measuredQualityConfigFromReport(
  report: AnswerQualityReport,
): MeasuredQualityConfig {
  return {
    schemaVersion: ANSWER_QUALITY_SCORE_SCHEMA_VERSION,
    scores: routingScoresFromReport(report),
  };
}

export interface MeasuredQualityPrior {
  score: number;
  samples: number;
  successRate: number;
}

/**
 * Return a measured score only when it has enough evidence to affect routing.
 * A single lucky answer, or a lane that usually fails, is not enough evidence.
 */
export function eligibleMeasuredQuality(
  scores: readonly MeasuredQualityScore[],
  modelId: string,
  category: KirTaskCategory,
  minimumSamples = MIN_ROUTING_SAMPLES,
): MeasuredQualityPrior | undefined {
  const eligible = (entry: MeasuredQualityScore) =>
    entry.modelId === modelId &&
    Number.isFinite(entry.score) &&
    entry.score >= 0 &&
    entry.score <= 100 &&
    Number.isFinite(entry.samples) &&
    entry.samples >= minimumSamples &&
    Number.isFinite(entry.successRate) &&
    entry.successRate >= MIN_ROUTING_SUCCESS_RATE &&
    entry.successRate <= 1;
  const specific = scores.find((entry) => entry.category === category && eligible(entry));
  const overall = scores.find((entry) => entry.category === 'overall' && eligible(entry));
  const selected = specific ?? overall;
  return selected
    ? { score: selected.score, samples: selected.samples, successRate: selected.successRate }
    : undefined;
}

/**
 * Blend the editorial prior with measured evidence. Two prior samples keep an
 * unmeasured lane from being arbitrarily promoted or demoted; up to ten real
 * samples can dominate the ordering. With no eligible measurements the original
 * editorial rank is returned unchanged.
 */
export function effectiveQualityRank(
  editorialRank: number,
  measured: MeasuredQualityPrior | undefined,
): number {
  if (
    !measured ||
    !Number.isFinite(editorialRank) ||
    !Number.isFinite(measured.score) ||
    !Number.isFinite(measured.samples)
  ) {
    return editorialRank;
  }
  const priorWeight = 2;
  const measuredWeight = Math.min(10, Math.max(0, measured.samples));
  const blended =
    (editorialRank * priorWeight + measured.score * measuredWeight) /
    (priorWeight + measuredWeight);
  return Math.round(blended * 100) / 100;
}
