/**
 * Contracts for Kavora's answer-quality benchmark.
 *
 * This module is deliberately independent of providers and the network. A live
 * adapter can supply real model output, while tests can supply scripted output.
 * Benchmark prompts and reference answers are public evaluation data; provider
 * credentials and raw upstream errors must never be added to these contracts.
 */
import type { Provider } from '../provider-client';
import type { KirTaskCategory } from '../kir/contracts';

export const ANSWER_QUALITY_DIMENSIONS = [
  'correctness',
  'completeness',
  'clarity',
  'relevance',
  'instructionFollowing',
  'contextAwareness',
] as const;

export type AnswerQualityDimension = (typeof ANSWER_QUALITY_DIMENSIONS)[number];
export type AnswerQualityScores = Record<AnswerQualityDimension, number>;

/** A fact can have several equivalent wordings. Each alternative is matched literally after normalization. */
export type AnswerQualityFact = string | readonly string[];

export type AnswerQualityFormat = 'short' | 'paragraph' | 'steps' | 'table' | 'code' | 'list' | 'json';

/** Explicit user instructions are evaluated separately from general writing quality. */
export interface AnswerQualityConstraints {
  maxSentences?: number;
  maxWords?: number;
  minWords?: number;
  format?: AnswerQualityFormat;
  noHeadings?: boolean;
  noMarkdown?: boolean;
  language?: 'en' | 'hi';
}

export interface AnswerQualityMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface AnswerQualityCase {
  id: string;
  /** The KIR task category used when aggregating results for routing. */
  subject: KirTaskCategory;
  prompt: string;
  /** A concise reference answer used by the optional independent judge. */
  referenceAnswer: string;
  /** Facts that a complete answer should communicate, in any listed wording. */
  requiredFacts: readonly AnswerQualityFact[];
  /** Claims that would make the answer materially incorrect. */
  forbiddenClaims?: readonly string[];
  constraints?: AnswerQualityConstraints;
  /** Earlier turns for context-awareness cases. */
  history?: readonly AnswerQualityMessage[];
  /** Append Kavora's deep-answer writing contract for this benchmark turn. */
  deep?: boolean;
}

export interface AnswerQualityModelTarget {
  /** Stable registry id, for example `anthropic:claude-sonnet-4-6`. */
  id: string;
  provider: Provider;
  model: string;
  /** False for providers/models that reject sampling parameters. */
  supportsTemperature?: boolean;
}

export interface AnswerQualityUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface AnswerGenerationRequest {
  model: AnswerQualityModelTarget;
  messages: readonly (
    | { role: 'system'; content: string }
    | AnswerQualityMessage
  )[];
  maxOutputTokens: number;
  temperature?: number;
  signal?: AbortSignal;
}

export interface AnswerGenerationResult {
  text: string;
  /** Measured time to the first non-empty answer chunk. */
  ttftMs?: number;
  latencyMs?: number;
  usage?: AnswerQualityUsage;
  finishReason?: 'length' | 'stop' | 'other';
}

/** Injected by the live provider adapter or a deterministic test double. */
export type AnswerGenerator = (
  request: AnswerGenerationRequest,
) => Promise<AnswerGenerationResult>;

export interface AnswerQualityEvaluation {
  caseId: string;
  scores: AnswerQualityScores;
  overall: number;
  issues: readonly string[];
  matchedFacts: number;
  totalFacts: number;
  method: 'deterministic' | 'deterministic+judge';
  truncated: boolean;
  /** Numeric independent-judge scores, when a judge was available and valid. */
  judgeScores?: AnswerQualityScores;
  judgeOverall?: number;
  judgeStatus?: 'ok' | 'unavailable' | 'invalid';
}

export type AnswerQualityErrorCode =
  | 'generation_failed'
  | 'timeout'
  | 'cancelled'
  | 'provider_not_configured'
  | 'empty_answer';

export interface AnswerQualityResult {
  caseId: string;
  subject: KirTaskCategory;
  model: AnswerQualityModelTarget;
  ok: boolean;
  evaluation?: AnswerQualityEvaluation;
  errorCode?: AnswerQualityErrorCode;
  latencyMs: number;
  ttftMs?: number;
  usage?: AnswerQualityUsage;
  /** Raw answers are opt-in and are never included in routing-score exports. */
  answer?: string;
}

export interface AnswerQualityAggregate {
  modelId: string;
  provider: Provider;
  model: string;
  /** `overall` is the cross-subject aggregate; other values are KIR categories. */
  category: KirTaskCategory | 'overall';
  score: number;
  /** Total attempted cases, including failures. */
  samples: number;
  successfulSamples: number;
  successRate: number;
  dimensions: AnswerQualityScores;
  meanLatencyMs: number;
  meanTtftMs?: number;
  method: 'deterministic' | 'deterministic+judge';
}

export interface AnswerQualityReport {
  schemaVersion: 1;
  datasetVersion: string;
  generatedAt: string;
  method: 'deterministic' | 'deterministic+judge';
  cases: number;
  results: readonly AnswerQualityResult[];
  aggregates: readonly AnswerQualityAggregate[];
  summary: {
    models: number;
    runs: number;
    succeeded: number;
    failed: number;
    meanScore: number;
  };
}

export interface AnswerQualityRunOptions {
  cases: readonly AnswerQualityCase[];
  models: readonly AnswerQualityModelTarget[];
  generate: AnswerGenerator;
  /** Optional independent judge. It receives the reference answer, never credentials. */
  judge?: {
    generate: AnswerGenerator;
    model: AnswerQualityModelTarget;
  };
  includeAnswers?: boolean;
  /** Maximum concurrent case/model runs. Defaults to 1 to protect provider rate limits. */
  concurrency?: number;
  /** Per-generation timeout. Defaults to 120 seconds. */
  timeoutMs?: number;
  /** Optional caller cancellation, combined with the per-generation timeout. */
  signal?: AbortSignal;
  datasetVersion?: string;
  now?: () => number;
  onProgress?: (result: AnswerQualityResult) => void;
}
