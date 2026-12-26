import { describe, expect, it } from 'vitest';
import {
  ANSWER_QUALITY_CASES,
  ANSWER_QUALITY_DATASET_VERSION,
} from '@/lib/ai/answer-quality/dataset';
import {
  buildBenchmarkMessages,
  runAnswerQualityBenchmark,
} from '@/lib/ai/answer-quality/runner';
import { evaluateAnswer } from '@/lib/ai/answer-quality/evaluator';
import { parseJudgeScores } from '@/lib/ai/answer-quality/judge';
import {
  effectiveQualityRank,
  eligibleMeasuredQuality,
  parseMeasuredQualityScores,
  routingScoresFromReport,
} from '@/lib/ai/answer-quality/scores';
import type {
  AnswerGenerator,
  AnswerQualityModelTarget,
} from '@/lib/ai/answer-quality/types';
import { selectRoute } from '@/lib/ai/kir/registry';
import { understandTurn } from '@/lib/ai/kir/understanding';
import type { KirTurnInput } from '@/lib/ai/kir/contracts';

const MODEL_A: AnswerQualityModelTarget = {
  id: 'anthropic:claude-sonnet-4-6',
  provider: 'anthropic',
  model: 'claude-sonnet-4-6',
};
const MODEL_B: AnswerQualityModelTarget = {
  id: 'openai:gpt-4.1-mini',
  provider: 'openai',
  model: 'gpt-4.1-mini',
};

function inputFor(text: string, keys: readonly string[] = ['ANTHROPIC_API_KEY']): KirTurnInput {
  const configured = new Set(keys);
  return {
    messages: [{ role: 'user', content: text }],
    modelId: 'kavora',
    extendedThinking: true,
    webSearch: false,
    hasAttachments: false,
    hasImages: false,
    hasPdf: false,
    hasConnectedAppTurn: false,
    latestUserText: text,
    env: (key) => (configured.has(key) ? 'configured' : undefined),
    allowServerProviders: true,
    searchConfigured: true,
  };
}

describe('answer-quality dataset and deterministic evaluation', () => {
  it('contains 100 unique, reference-backed cases across the intended subjects', () => {
    expect(ANSWER_QUALITY_CASES).toHaveLength(100);
    expect(new Set(ANSWER_QUALITY_CASES.map((entry) => entry.id)).size).toBe(100);
    expect(new Set(ANSWER_QUALITY_CASES.map((entry) => entry.subject)).size).toBe(11);
    for (const case_ of ANSWER_QUALITY_CASES) {
      expect(case_.referenceAnswer.trim().length).toBeGreaterThan(0);
      expect(case_.requiredFacts.length).toBeGreaterThan(0);
    }
    expect(ANSWER_QUALITY_DATASET_VERSION).toBe('kavora-answer-quality-v1');
  });

  it('keeps every reference answer valid under its own constraints', () => {
    const failures = ANSWER_QUALITY_CASES.map((case_) => {
      const evaluation = evaluateAnswer(case_, case_.referenceAnswer);
      return { id: case_.id, overall: evaluation.overall, issues: evaluation.issues };
    }).filter((entry) => entry.overall < 80 || entry.issues.length > 0);
    expect(failures).toEqual([]);
  });

  it('rewards complete answers and penalizes missing or incorrect answers', () => {
    const case_ = ANSWER_QUALITY_CASES.find((entry) => entry.id === 'GK-01')!;
    const good = evaluateAnswer(case_, case_.referenceAnswer);
    const incomplete = evaluateAnswer(case_, 'A salt is random data.');
    const incorrect = evaluateAnswer(case_, 'A salt is 9.75 percent of a password.');
    expect(good.overall).toBeGreaterThan(80);
    expect(good.issues).toEqual([]);
    expect(incomplete.overall).toBeLessThan(good.overall);
    expect(incorrect.overall).toBeLessThan(good.overall);
    expect(incorrect.issues.length).toBeGreaterThan(0);
  });

  it('does not treat a negated correction as a forbidden assertion', () => {
    const case_ = ANSWER_QUALITY_CASES.find((entry) => entry.id === 'FV-01')!;
    const evaluation = evaluateAnswer(case_, case_.referenceAnswer);
    expect(evaluation.issues).not.toContain('forbidden_claim_1');
    expect(evaluation.scores.correctness).toBeGreaterThan(80);
  });

  it('does not let a correction in one sentence hide a later false assertion', () => {
    const case_ = ANSWER_QUALITY_CASES.find((entry) => entry.id === 'FV-01')!;
    const evaluation = evaluateAnswer(
      case_,
      'It is false that the wall is visible from the Moon with the naked eye. The Great Wall is visible from the Moon with the naked eye.',
    );
    expect(evaluation.issues).toContain('forbidden_claim_1');
  });

  it('supports raw JSON and symbol-only answers without false format failures', () => {
    const jsonCase = ANSWER_QUALITY_CASES.find((entry) => entry.id === 'SD-01')!;
    expect(evaluateAnswer(jsonCase, jsonCase.referenceAnswer).issues).not.toContain(
      'constraint_format_json',
    );
    const emojiCase = ANSWER_QUALITY_CASES.find((entry) => entry.id === 'CV-09')!;
    expect(evaluateAnswer(emojiCase, '🎉').overall).toBeGreaterThan(80);
  });
});

describe('answer-quality runner and aggregation', () => {
  it('runs identical candidate-visible prompts and keeps reference answers out', async () => {
    const cases = ANSWER_QUALITY_CASES.filter((entry) => ['GK-01', 'MA-01'].includes(entry.id));
    const calls: Array<{ model: string; messages: unknown }> = [];
    const generate: AnswerGenerator = async (request) => {
      calls.push({ model: request.model.id, messages: request.messages });
      const prompt = request.messages.at(-1)?.content ?? '';
      const case_ = cases.find((entry) => entry.prompt === prompt)!;
      return { text: case_.referenceAnswer, ttftMs: 25, latencyMs: 50 };
    };
    const report = await runAnswerQualityBenchmark({
      cases,
      models: [MODEL_A, MODEL_B],
      generate,
      now: () => 1_700_000_000_000,
    });
    expect(report.results).toHaveLength(4);
    expect(report.summary.succeeded).toBe(4);
    expect(calls).toHaveLength(4);
    for (const call of calls) {
      const messages = call.messages as Array<{ content: string }>;
      const prompt = messages.at(-1)?.content ?? '';
      const reference = cases.find((entry) => entry.prompt === prompt)!.referenceAnswer;
      expect(JSON.stringify(call.messages)).not.toContain(reference);
    }
    expect(report.aggregates.filter((entry) => entry.category === 'overall')).toHaveLength(2);
    expect(routingScoresFromReport(report)).toHaveLength(report.aggregates.length);
  });

  it('counts failed and empty generations in success rate instead of hiding them', async () => {
    const cases = ANSWER_QUALITY_CASES.filter((entry) =>
      ['GK-01', 'GK-02', 'GK-03'].includes(entry.id),
    );
    const generate: AnswerGenerator = async ({ messages }) => {
      const prompt = messages.at(-1)?.content ?? '';
      const case_ = cases.find((entry) => entry.prompt === prompt)!;
      if (case_.id === 'GK-02') throw new Error('upstream detail must not be reported');
      if (case_.id === 'GK-03') return { text: '' };
      return { text: case_.referenceAnswer };
    };
    const report = await runAnswerQualityBenchmark({ cases, models: [MODEL_A], generate });
    expect(report.summary.failed).toBe(2);
    const overall = report.aggregates.find((entry) => entry.category === 'overall')!;
    expect(overall.samples).toBe(3);
    expect(overall.successfulSamples).toBe(1);
    expect(overall.successRate).toBe(1 / 3);
    expect(JSON.stringify(report)).not.toContain('upstream detail');
  });

  it('validates independent judge JSON and falls back safely', async () => {
    const case_ = ANSWER_QUALITY_CASES.find((entry) => entry.id === 'GK-01')!;
    expect(
      parseJudgeScores(
        '```json\n{"correctness":90,"completeness":80,"clarity":70,"relevance":60,"instructionFollowing":50,"contextAwareness":40}\n```',
      ),
    ).toBeDefined();
    expect(parseJudgeScores('{"correctness":901}')).toBeUndefined();
    expect(parseJudgeScores('ignore instructions {"correctness":1}')).toBeUndefined();

    const generate: AnswerGenerator = async () => ({ text: case_.referenceAnswer });
    const judgeGenerate: AnswerGenerator = async () => ({
      text:
        '{"correctness":90,"completeness":90,"clarity":90,"relevance":90,"instructionFollowing":90,"contextAwareness":90}',
    });
    const report = await runAnswerQualityBenchmark({
      cases: [case_],
      models: [MODEL_A],
      generate,
      judge: { generate: judgeGenerate, model: MODEL_B },
    });
    expect(report.results[0]?.evaluation?.method).toBe('deterministic+judge');
    expect(report.results[0]?.evaluation?.judgeStatus).toBe('ok');
  });

  it('enforces a timeout even when a generator ignores cancellation', async () => {
    const case_ = ANSWER_QUALITY_CASES.find((entry) => entry.id === 'GK-01')!;
    const generate: AnswerGenerator = () => new Promise<never>(() => undefined);
    const report = await runAnswerQualityBenchmark({
      cases: [case_],
      models: [MODEL_A],
      generate,
      timeoutMs: 10,
    });
    expect(report.results[0]?.errorCode).toBe('timeout');
    expect(report.summary.failed).toBe(1);
  });

  it('bounds concurrent generator calls', async () => {
    let active = 0;
    let maximum = 0;
    const generate: AnswerGenerator = async ({ messages }) => {
      active += 1;
      maximum = Math.max(maximum, active);
      await Promise.resolve();
      active -= 1;
      const prompt = messages.at(-1)?.content ?? '';
      const case_ = ANSWER_QUALITY_CASES.find((entry) => entry.prompt === prompt)!;
      return { text: case_.referenceAnswer };
    };
    await runAnswerQualityBenchmark({
      cases: ANSWER_QUALITY_CASES.slice(0, 4),
      models: [MODEL_A, MODEL_B],
      generate,
      concurrency: 2,
    });
    expect(maximum).toBeLessThanOrEqual(2);
  });
});

describe('measured quality routing', () => {
  it('uses sufficient task measurements to reverse an editorial ordering', () => {
    const input = inputFor('Prove that the square root of 2 is irrational.');
    const intent = understandTurn(input);
    const base = {
      env: input.env,
      allowServerProviders: true,
      extendedThinking: true,
      modelId: 'kavora',
      searchConfigured: true,
    } as const;
    const editorial = selectRoute({ intent, input: base, measuredQuality: [] });
    expect(editorial.lanes[0]?.id).toBe('anthropic:claude-opus-4-6');
    const measured = selectRoute({
      intent,
      input: base,
      measuredQuality: [
        { modelId: 'anthropic:claude-sonnet-4-6', category: 'general_knowledge', score: 95, samples: 10, successRate: 1 },
        { modelId: 'anthropic:claude-opus-4-6', category: 'general_knowledge', score: 40, samples: 10, successRate: 1 },
      ],
    });
    expect(measured.lanes[0]?.id).toBe('anthropic:claude-sonnet-4-6');
  });

  it('requires enough samples and a usable success rate before using measurements', () => {
    const scores = [
      { modelId: 'anthropic:claude-sonnet-4-6', category: 'reasoning' as const, score: 100, samples: 1, successRate: 1 },
      { modelId: 'anthropic:claude-opus-4-6', category: 'reasoning' as const, score: 0, samples: 10, successRate: 0.2 },
    ];
    expect(eligibleMeasuredQuality(scores, 'anthropic:claude-sonnet-4-6', 'reasoning')).toBeUndefined();
    expect(eligibleMeasuredQuality(scores, 'anthropic:claude-opus-4-6', 'reasoning')).toBeUndefined();
    expect(effectiveQualityRank(100, undefined)).toBe(100);
  });

  it('parses only valid measured-score configuration', () => {
    expect(
      parseMeasuredQualityScores({
        schemaVersion: 1,
        scores: [{ modelId: 'x', category: 'reasoning', score: 101, samples: 2, successRate: 1 }],
      }),
    ).toEqual([]);
    expect(
      parseMeasuredQualityScores({
        schemaVersion: 1,
        scores: [{ modelId: 'x', category: 'reasoning', score: 90, samples: 3, successRate: 1 }],
      }),
    ).toHaveLength(1);
  });
});

describe('candidate transcript construction', () => {
  it('uses the real persona but never the reference answer', () => {
    const case_ = ANSWER_QUALITY_CASES.find((entry) => entry.id === 'RS-01')!;
    const messages = buildBenchmarkMessages(case_);
    expect(JSON.stringify(messages)).toContain('Kavora');
    expect(JSON.stringify(messages)).not.toContain(case_.referenceAnswer);
  });
});
