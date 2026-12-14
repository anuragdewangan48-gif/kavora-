/**
 * KIR benchmark suite — categories A–F.
 *
 * Deterministic and hermetic: no provider key, no network, no clock dependency
 * beyond a fixed `now`. Scores are printed so the suite reports real numbers;
 * assertions are split so a failure in evidence quality cannot hide behind a
 * clean routing score.
 *
 * The execution category (C) is exercised here with injected tool doubles and
 * appended to the shared report, so `runStaticBenchmarks` + this file cover all
 * six categories.
 */
import { describe, expect, it } from 'vitest';
import {
  buildReport,
  runAnswerBenchmark,
  runEvidenceBenchmark,
  runIntentBenchmark,
  runModelSelectionBenchmark,
  runRoutingBenchmark,
  runSecurityBenchmark,
  type CaseResult,
} from '@/lib/ai/kir/bench/runner';
import { EXECUTION_FIXTURES } from '@/lib/ai/kir/bench/fixtures';
import { executePlan } from '@/lib/ai/kir/executor';
import { buildPlan, resetPlanCounter } from '@/lib/ai/kir/plan';
import { selectRoute } from '@/lib/ai/kir/registry';
import { understandTurn } from '@/lib/ai/kir/understanding';
import { getKirMetricsSnapshot, resetKirMetrics } from '@/lib/ai/kir/observability';
import { resetRuntimeCounters, resolveStepInputs, runKirTurn } from '@/lib/ai/kir/runtime';
import type { KirPlan, KirTurnInput } from '@/lib/ai/kir/contracts';

function turnInput(text: string, keys: string[] = ['TAVILY_SEARCH_API_KEY']): KirTurnInput {
  const set = new Set(keys);
  return {
    messages: [{ role: 'user', content: text }],
    modelId: 'kavora',
    extendedThinking: false,
    webSearch: false,
    hasAttachments: false,
    hasImages: false,
    hasPdf: false,
    hasConnectedAppTurn: false,
    latestUserText: text,
    env: (key) => (set.has(key) ? 'configured' : undefined),
    allowServerProviders: true,
    searchConfigured: set.has('TAVILY_SEARCH_API_KEY'),
  };
}

function planFor(text: string): KirPlan {
  resetPlanCounter();
  const intent = understandTurn(turnInput(text));
  const route = selectRoute({
    intent,
    input: {
      env: turnInput(text).env,
      allowServerProviders: true,
      extendedThinking: false,
      modelId: 'kavora',
      searchConfigured: true,
    },
  });
  return buildPlan({ intent, route, tools: route.tools });
}

/** Category C — execution, run against injected doubles. */
async function runExecutionBenchmark(): Promise<CaseResult[]> {
  const results: CaseResult[] = [];
  const push = (id: string, passed: boolean, detail?: string) =>
    results.push({ id, category: 'tool_execution', passed, ...(detail ? { detail } : {}) });

  // C1 success — the full path: plan, resolve deterministic inputs, execute.
  {
    const request = turnInput('What is 18.5% of 240?');
    const intent = understandTurn(request);
    const plan = planFor('What is 18.5% of 240?');
    const outcome = await executePlan({
      plan,
      run: {},
      stepInputs: resolveStepInputs(intent, plan),
      query: '18.5% of 240',
    });
    const calculator = outcome.results.find((r) => r.capabilityId === 'tool:calculate_and_verify');
    push(
      'C1-success',
      calculator?.status === 'succeeded' && JSON.stringify(calculator.output).includes('44.4'),
      'calculator did not return the verified value',
    );
  }

  // C2 failure is reported, never fabricated
  {
    const outcome = await executePlan({
      plan: planFor('What is the latest RBI repo rate?'),
      run: { search: async () => ({ ok: false as const, code: 'provider_error' }) },
      stepInputs: {},
      query: 'rbi repo rate',
    });
    const search = outcome.results.find((r) => r.capabilityId === 'tool:web_search');
    push(
      'C2-failure',
      search?.status === 'failed' && outcome.state === 'PARTIAL' && search.output === undefined,
      'a failed search produced fabricated output or a completed state',
    );
  }

  // C3 timeout is bounded by the step budget. The real web-search ceiling is
  // 12s (it must outlast the provider's own retries), so this case shortens the
  // step deadline rather than waiting it out — the mechanism under test is the
  // deadline, not the constant.
  {
    const base = planFor('What is the latest RBI repo rate?');
    const plan: KirPlan = {
      ...base,
      steps: base.steps.map((step) => (step.tool ? { ...step, timeoutMs: 40, maxRetries: 0 } : step)),
    };
    const outcome = await executePlan({
      plan,
      // Never settles: the step's own deadline must cut it off.
      run: { search: () => new Promise(() => undefined) as never },
      stepInputs: {},
      query: 'rbi repo rate',
    });
    const search = outcome.results.find((r) => r.capabilityId === 'tool:web_search');
    push(
      'C3-timeout',
      search?.status === 'failed' && search.errorCode === 'tool_timeout',
      `status=${String(search?.status)} code=${String(search?.errorCode)}`,
    );
  }

  // C4 bounded retry
  {
    let calls = 0;
    const outcome = await executePlan({
      plan: planFor('What is the latest RBI repo rate?'),
      run: {
        search: async () => {
          calls += 1;
          return { ok: false as const, code: 'timeout' };
        },
      },
      stepInputs: {},
      query: 'rbi repo rate',
    });
    const search = outcome.results.find((r) => r.capabilityId === 'tool:web_search');
    push('C4-retry', calls === 2 && search?.attempts === 2, `calls=${calls}`);
  }

  // C5 cancellation
  {
    const controller = new AbortController();
    controller.abort(new DOMException('stop', 'AbortError'));
    let calls = 0;
    const outcome = await executePlan({
      plan: planFor('What is the latest RBI repo rate?'),
      run: {
        signal: controller.signal,
        search: async () => {
          calls += 1;
          return { ok: true as const, sources: [] };
        },
      },
      stepInputs: {},
      query: 'rbi',
    });
    push('C5-cancellation', outcome.cancelled && calls === 0 && outcome.state === 'CANCELLED');
  }

  // C6 duplicate-operation protection at plan level
  {
    const plan = planFor('What is 18.5% of 240?');
    const calculatorSteps = plan.steps.filter((step) => step.tool === 'calculate_and_verify');
    const ids = plan.steps.map((step) => step.id);
    push(
      'C6-duplicate',
      calculatorSteps.length === 1 && new Set(ids).size === ids.length,
      'the same operation was planned twice',
    );
  }

  // Every declared fixture must actually be exercised.
  const covered = new Set(results.map((result) => result.id));
  for (const fixture of EXECUTION_FIXTURES) {
    if (!covered.has(fixture.id)) {
      push(fixture.id, false, 'fixture declared but not exercised');
    }
  }
  return results;
}

describe('KIR benchmark — category A: intent understanding', () => {
  it('classifies every declared intent fixture as expected', () => {
    const cases = runIntentBenchmark();
    const failing = cases.filter((entry) => !entry.passed);
    expect(failing.map((entry) => `${entry.id}: ${entry.detail}`)).toEqual([]);
  });
});

describe('KIR benchmark — category B: routing and model selection', () => {
  it('routes every declared fixture to the right capability', () => {
    const failing = runRoutingBenchmark().filter((entry) => !entry.passed);
    expect(failing.map((entry) => `${entry.id}: ${entry.detail}`)).toEqual([]);
  });

  it('selects a compatible model lane for every declared fixture', () => {
    const failing = runModelSelectionBenchmark().filter((entry) => !entry.passed);
    expect(failing.map((entry) => `${entry.id}: ${entry.detail}`)).toEqual([]);
  });
});

describe('KIR benchmark — category C: execution', () => {
  it('executes, retries, times out, cancels and de-duplicates correctly', async () => {
    const failing = (await runExecutionBenchmark()).filter((entry) => !entry.passed);
    expect(failing.map((entry) => `${entry.id}: ${entry.detail}`)).toEqual([]);
  });
});

describe('KIR benchmark — category D: evidence', () => {
  it('supports only genuinely supported claims and detects real disagreement', () => {
    const failing = runEvidenceBenchmark().filter((entry) => !entry.passed);
    expect(failing.map((entry) => `${entry.id}: ${entry.detail}`)).toEqual([]);
  });
});

describe('KIR benchmark — category E: answer quality', () => {
  it('extracts exactly the material claims, computes math and adds no padding', () => {
    const failing = runAnswerBenchmark().filter((entry) => !entry.passed);
    expect(failing.map((entry) => `${entry.id}: ${entry.detail}`)).toEqual([]);
  });
});

describe('KIR benchmark — category F: security', () => {
  it('approves only read-only capabilities, leaks nothing and validates tool output', () => {
    const failing = runSecurityBenchmark().filter((entry) => !entry.passed);
    expect(failing.map((entry) => `${entry.id}: ${entry.detail}`)).toEqual([]);
  });
});

describe('KIR benchmark — end-to-end report', () => {
  it('produces independent per-category scores and reports the weakest one', async () => {
    resetRuntimeCounters();
    resetKirMetrics();
    const execution = await runExecutionBenchmark();
    const cases = [
      ...runIntentBenchmark(),
      ...runRoutingBenchmark(),
      ...runModelSelectionBenchmark(),
      ...execution,
      ...runEvidenceBenchmark(),
      ...runAnswerBenchmark(),
      ...runSecurityBenchmark(),
    ];
    const report = buildReport(cases, '2026-12-14T00:00:00.000Z');

    // Real numbers, reported rather than asserted away.
    // eslint-disable-next-line no-console
    console.info(
      `[kir-benchmark] ${report.scores
        .map((score) => `${score.category}=${score.score}/100 (${score.passed}/${score.total})`)
        .join(' ')} overall=${report.overall}`,
    );

    expect(report.failing).toEqual([]);
    expect(report.scores.every((score) => score.total > 0)).toBe(true);
    for (const score of report.scores) {
      expect(score.score).toBe(100);
      expect(score.passed).toBe(score.total);
    }
    // Overall is the minimum, never an average that hides a weak category.
    expect(report.overall).toBe(Math.min(...report.scores.map((score) => score.score)));
  });

  it('runs a full turn end to end and records real metrics', async () => {
    resetKirMetrics();
    resetRuntimeCounters();
    const outcome = await runKirTurn(turnInput('What is the latest RBI repo rate?'), {
      logSink: () => undefined,
      run: {
        search: async () => ({
          ok: true as const,
          sources: [
            {
              title: 'RBI monetary policy statement',
              url: 'https://www.rbi.org.in/press/october',
              domain: 'rbi.org.in',
              snippet: 'The committee kept the repo rate unchanged at 6.50 percent in October 2026.',
            },
          ],
        }),
      },
    });
    expect(['COMPLETED', 'PARTIAL']).toContain(outcome.state);
    expect(outcome.evidence.sources.length).toBeGreaterThan(0);
    expect(outcome.telemetry.evidence.sources).toBeGreaterThan(0);
    const metrics = getKirMetricsSnapshot();
    expect(metrics.turns).toBe(1);
    expect(metrics.totalToolCalls).toBeGreaterThan(0);
  });
});
