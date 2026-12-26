/**
 * Provider-independent answer-quality benchmark runner.
 *
 * The runner never reads environment variables or makes network requests. It
 * accepts an injected generator, which makes the complete evaluation pipeline
 * testable offline and lets the CLI use the real provider streamer.
 */
import {
  KAVORA_LONGFORM_WRITING_RULES,
  KAVORA_SYSTEM_PROMPT,
} from '../../../config/persona';
import { ANSWER_QUALITY_DATASET_VERSION } from './dataset';
import { evaluateAnswer } from './evaluator';
import { runJudge } from './judge';
import {
  ANSWER_QUALITY_DIMENSIONS,
  type AnswerQualityAggregate,
  type AnswerQualityCase,
  type AnswerQualityEvaluation,
  type AnswerQualityModelTarget,
  type AnswerQualityReport,
  type AnswerQualityResult,
  type AnswerQualityRunOptions,
  type AnswerQualityScores,
} from './types';

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_CONCURRENCY = 1;
const MAX_CONCURRENCY = 4;

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

function emptyScores(): AnswerQualityScores {
  return Object.fromEntries(
    ANSWER_QUALITY_DIMENSIONS.map((dimension) => [dimension, 0]),
  ) as AnswerQualityScores;
}

function average(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** Enforce cancellation even when an injected generator ignores its signal. */
async function withAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw signal.reason;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/** Build the exact candidate-visible transcript. Reference answers are never included. */
export function buildBenchmarkMessages(
  benchmarkCase: AnswerQualityCase,
): readonly (
  | { role: 'system'; content: string }
  | { role: 'user' | 'assistant'; content: string }
)[] {
  const system = [
    KAVORA_SYSTEM_PROMPT,
    benchmarkCase.deep ? KAVORA_LONGFORM_WRITING_RULES : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  return [
    { role: 'system' as const, content: system },
    ...(benchmarkCase.history ?? []),
    { role: 'user' as const, content: benchmarkCase.prompt },
  ];
}

function mergeJudgeEvaluation(
  deterministic: AnswerQualityEvaluation,
  judge: Awaited<ReturnType<typeof runJudge>>,
): AnswerQualityEvaluation {
  if (judge.status !== 'ok') {
    return { ...deterministic, judgeStatus: judge.status };
  }
  const scores = Object.fromEntries(
    ANSWER_QUALITY_DIMENSIONS.map((dimension) => [
      dimension,
      round((deterministic.scores[dimension] + judge.scores[dimension]) / 2),
    ]),
  ) as AnswerQualityScores;
  const deterministicOverall = deterministic.overall;
  const blended = round((deterministicOverall + judge.overall) / 2);
  // A judge cannot launder an empty, truncated, or explicitly incorrect answer
  // into a high routing score. Other dimensions can still improve from judging.
  const hardFailure = deterministic.issues.some((issue) =>
    /^(?:empty_answer|truncated|forbidden_claim_)/.test(issue),
  );
  return {
    ...deterministic,
    scores,
    overall: hardFailure ? Math.min(blended, deterministicOverall) : blended,
    method: 'deterministic+judge',
    judgeScores: judge.scores,
    judgeOverall: judge.overall,
    judgeStatus: 'ok',
  };
}

function errorCodeFor(error: unknown, aborted: boolean, externalAborted: boolean): AnswerQualityResult['errorCode'] {
  if (externalAborted) return 'cancelled';
  if (aborted) return 'timeout';
  if (typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'ProviderNotConfiguredError') {
    return 'provider_not_configured';
  }
  return 'generation_failed';
}

async function runOne(
  benchmarkCase: AnswerQualityCase,
  model: AnswerQualityModelTarget,
  options: AnswerQualityRunOptions,
): Promise<AnswerQualityResult> {
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const externalSignal = options.signal;
  const abortFromExternal = () => controller.abort(externalSignal?.reason);
  if (externalSignal?.aborted) abortFromExternal();
  else externalSignal?.addEventListener('abort', abortFromExternal, { once: true });
  const timer = setTimeout(
    () => controller.abort(new DOMException('Answer-quality generation timed out.', 'TimeoutError')),
    timeoutMs,
  );
  const started = now();
  let result: AnswerQualityResult;
  try {
    const generated = await withAbort(
      options.generate({
        model,
        messages: buildBenchmarkMessages(benchmarkCase),
        maxOutputTokens: benchmarkCase.deep ? 4_096 : 2_048,
        temperature: model.supportsTemperature === false ? undefined : 0.2,
        signal: controller.signal,
      }),
      controller.signal,
    );
    const latencyMs = Math.max(0, generated.latencyMs ?? now() - started);
    const deterministic = evaluateAnswer(benchmarkCase, generated.text, {
      truncated: generated.finishReason === 'length',
    });
    let evaluation = deterministic;
    if (generated.text.trim() && options.judge) {
      const judgeController = new AbortController();
      const judgeTimer = setTimeout(
        () => judgeController.abort(new DOMException('Answer-quality judge timed out.', 'TimeoutError')),
        timeoutMs,
      );
      const judgeAbort = () => judgeController.abort(controller.signal.reason);
      if (controller.signal.aborted) judgeAbort();
      else controller.signal.addEventListener('abort', judgeAbort, { once: true });
      try {
        const judged = await runJudge(benchmarkCase, generated.text, {
          generate: (request) =>
            withAbort(
              options.judge!.generate(request),
              request.signal ?? judgeController.signal,
            ),
          model: options.judge.model,
          signal: judgeController.signal,
        });
        evaluation = mergeJudgeEvaluation(deterministic, judged);
      } finally {
        clearTimeout(judgeTimer);
        controller.signal.removeEventListener('abort', judgeAbort);
      }
    }
    const empty = generated.text.trim().length === 0;
    result = {
      caseId: benchmarkCase.id,
      subject: benchmarkCase.subject,
      model: { ...model },
      ok: !empty,
      evaluation,
      ...(empty ? { errorCode: 'empty_answer' as const } : {}),
      latencyMs,
      ...(generated.ttftMs !== undefined ? { ttftMs: generated.ttftMs } : {}),
      ...(generated.usage ? { usage: generated.usage } : {}),
      ...(options.includeAnswers ? { answer: generated.text } : {}),
    };
  } catch (error) {
    result = {
      caseId: benchmarkCase.id,
      subject: benchmarkCase.subject,
      model: { ...model },
      ok: false,
      errorCode: errorCodeFor(error, controller.signal.aborted, externalSignal?.aborted === true),
      latencyMs: Math.max(0, now() - started),
    };
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', abortFromExternal);
  }
  try {
    options.onProgress?.(result);
  } catch {
    // Progress observers must not invalidate an otherwise valid measurement.
  }
  return result;
}

function aggregateGroup(
  model: AnswerQualityModelTarget,
  category: AnswerQualityAggregate['category'],
  results: readonly AnswerQualityResult[],
): AnswerQualityAggregate {
  const successful = results.filter((result) => result.ok && result.evaluation);
  const dimensions = emptyScores();
  for (const dimension of ANSWER_QUALITY_DIMENSIONS) {
    dimensions[dimension] = round(
      average(successful.map((result) => result.evaluation!.scores[dimension])),
    );
  }
  const ttftValues = successful
    .map((result) => result.ttftMs)
    .filter((value): value is number => value !== undefined);
  const hasJudge = successful.some((result) => result.evaluation?.method === 'deterministic+judge');
  return {
    modelId: model.id,
    provider: model.provider,
    model: model.model,
    category,
    score: round(average(successful.map((result) => result.evaluation!.overall))),
    samples: results.length,
    successfulSamples: successful.length,
    successRate: results.length === 0 ? 0 : successful.length / results.length,
    dimensions,
    meanLatencyMs: Math.round(average(results.map((result) => result.latencyMs))),
    ...(ttftValues.length > 0 ? { meanTtftMs: Math.round(average(ttftValues)) } : {}),
    method: hasJudge ? 'deterministic+judge' : 'deterministic',
  };
}

/** Aggregate per-subject and overall scores without averaging away failures. */
export function aggregateAnswerQualityResults(
  results: readonly AnswerQualityResult[],
): AnswerQualityAggregate[] {
  const models = new Map<string, AnswerQualityModelTarget>();
  for (const result of results) models.set(result.model.id, result.model);
  const aggregates: AnswerQualityAggregate[] = [];
  for (const model of models.values()) {
    const modelResults = results.filter((result) => result.model.id === model.id);
    aggregates.push(aggregateGroup(model, 'overall', modelResults));
    const subjects = [...new Set(modelResults.map((result) => result.subject))].sort();
    for (const subject of subjects) {
      aggregates.push(
        aggregateGroup(
          model,
          subject,
          modelResults.filter((result) => result.subject === subject),
        ),
      );
    }
  }
  return aggregates.sort(
    (a, b) =>
      a.modelId.localeCompare(b.modelId) ||
      (a.category === 'overall' ? -1 : b.category === 'overall' ? 1 : a.category.localeCompare(b.category)),
  );
}

/** Run every selected case against every selected model with bounded concurrency. */
export async function runAnswerQualityBenchmark(
  options: AnswerQualityRunOptions,
): Promise<AnswerQualityReport> {
  if (options.cases.length === 0) throw new Error('Answer-quality dataset is empty.');
  if (options.models.length === 0) throw new Error('No answer-quality models were selected.');
  const total = options.cases.length * options.models.length;
  const results = new Array<AnswerQualityResult | undefined>(total);
  const requestedConcurrency = Math.floor(options.concurrency ?? DEFAULT_CONCURRENCY);
  const concurrency = Math.max(
    1,
    Math.min(MAX_CONCURRENCY, Number.isFinite(requestedConcurrency) ? requestedConcurrency : 1),
  );
  let next = 0;
  const worker = async () => {
    while (next < total) {
      const index = next;
      next += 1;
      const caseIndex = Math.floor(index / options.models.length);
      const modelIndex = index % options.models.length;
      results[index] = await runOne(options.cases[caseIndex]!, options.models[modelIndex]!, options);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, total) }, () => worker()));
  const ordered = results.filter((result): result is AnswerQualityResult => result !== undefined);
  const aggregates = aggregateAnswerQualityResults(ordered);
  const successful = ordered.filter((result) => result.ok && result.evaluation);
  const now = options.now ?? Date.now;
  return {
    schemaVersion: 1,
    datasetVersion: options.datasetVersion ?? ANSWER_QUALITY_DATASET_VERSION,
    generatedAt: new Date(now()).toISOString(),
    method: ordered.some((result) => result.evaluation?.method === 'deterministic+judge')
      ? 'deterministic+judge'
      : 'deterministic',
    cases: options.cases.length,
    results: ordered,
    aggregates,
    summary: {
      models: new Set(ordered.map((result) => result.model.id)).size,
      runs: ordered.length,
      succeeded: successful.length,
      failed: ordered.length - successful.length,
      meanScore: round(average(successful.map((result) => result.evaluation!.overall))),
    },
  };
}
