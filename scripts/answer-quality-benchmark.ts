#!/usr/bin/env node
/**
 * Opt-in live answer-quality benchmark.
 *
 * Example:
 *   npm run answer-quality -- --live --models anthropic:claude-sonnet-4-6,openai:gpt-4.1-mini
 *   npm run answer-quality -- --live --limit 10 --judge anthropic:claude-opus-4-6 \
 *     --scores-out src/config/answer-quality-scores.json
 *
 * No command in the unit-test suite invokes this script. Provider hosts must be
 * reachable from the machine running it; credentials are read only server-side.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { ANSWER_QUALITY_CASES } from '../src/lib/ai/answer-quality/dataset.ts';
import { runAnswerQualityBenchmark } from '../src/lib/ai/answer-quality/runner.ts';
import { createProviderAnswerGenerator } from '../src/lib/ai/answer-quality/provider.ts';
import { measuredQualityConfigFromReport } from '../src/lib/ai/answer-quality/scores.ts';
import type {
  AnswerQualityModelTarget,
  AnswerQualityReport,
} from '../src/lib/ai/answer-quality/types.ts';
import { MODEL_CAPABILITIES } from '../src/lib/ai/kir/registry.ts';
import { providerApiKeys, providers } from '../src/lib/ai/provider-client.ts';

const DEFAULT_OUTPUT = 'artifacts/answer-quality/report.json';

class CliError extends Error {}

function usage(): string {
  return `Answer-quality benchmark (live provider calls require --live)

Usage:
  npm run answer-quality -- --live [options]
  npm run answer-quality -- --list-models

Options:
  --models=id1,id2       Exact KIR capability ids (default: all configured server lanes)
  --subjects=a,b         Filter dataset subjects (default: all)
  --limit=n              Run at most n selected cases (default: all 100)
  --concurrency=n        1–4 concurrent runs (default: 1)
  --timeout-ms=n         Per-generation timeout (default: 120000)
  --judge=provider:model Optional independent judge; must not be a selected candidate
  --output=path          Report path (default: ${DEFAULT_OUTPUT})
  --scores-out=path      Also export aggregate routing scores to this JSON file
  --include-answers      Include raw answers in the local report (not in routing scores)
  --list-models          List capability ids and whether their server key is configured
  --help                 Show this help

The report contains no provider keys or upstream error bodies. Live runs can
incur provider charges; start with --limit 10 and one or two models.`;
}

function argumentValue(args: readonly string[], name: string): string | undefined {
  const inline = args.find((arg) => arg.startsWith(`--${name}=`));
  if (inline) return inline.slice(name.length + 3);
  const index = args.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) throw new CliError(`Missing value for --${name}.`);
  return value;
}

function positiveInteger(value: string | undefined, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value)) throw new CliError(`--${name} must be a positive integer.`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new CliError(`--${name} must be a positive integer.`);
  }
  return parsed;
}

function parseList(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const values = value.split(',').map((entry) => entry.trim()).filter(Boolean);
  if (values.length === 0) throw new CliError('Model/subject lists cannot be empty.');
  return [...new Set(values)];
}

function targetFromId(id: string): AnswerQualityModelTarget {
  const capability = MODEL_CAPABILITIES.find((entry) => entry.id === id);
  if (!capability) throw new CliError(`Unknown model capability: ${id}.`);
  return {
    id: capability.id,
    provider: capability.provider,
    model: capability.model,
    supportsTemperature: capability.supportsTemperature,
  };
}

function configured(id: string, env: Record<string, string | undefined>): boolean {
  const capability = MODEL_CAPABILITIES.find((entry) => entry.id === id);
  return Boolean(capability && providerApiKeys(providers[capability.provider].env, env).length > 0);
}

function writeJson(path: string, value: unknown): void {
  const destination = resolve(path);
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function printSummary(report: AnswerQualityReport, output: string): void {
  console.log(
    JSON.stringify(
      {
        output,
        dataset: report.datasetVersion,
        cases: report.cases,
        models: report.summary.models,
        runs: report.summary.runs,
        succeeded: report.summary.succeeded,
        failed: report.summary.failed,
        meanScore: report.summary.meanScore,
        method: report.method,
        modelScores: report.aggregates
          .filter((entry) => entry.category === 'overall')
          .map((entry) => ({
            model: entry.modelId,
            score: entry.score,
            samples: entry.samples,
            successRate: entry.successRate,
            meanLatencyMs: entry.meanLatencyMs,
          })),
      },
      null,
      2,
    ),
  );
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.length === 0) {
    console.log(usage());
    return;
  }
  const knownFlags = new Set(['--live', '--include-answers', '--list-models']);
  const knownValues = new Set([
    'models',
    'subjects',
    'limit',
    'concurrency',
    'timeout-ms',
    'judge',
    'output',
    'scores-out',
  ]);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (knownFlags.has(arg)) continue;
    const valueName = [...knownValues].find(
      (name) => arg === `--${name}` || arg.startsWith(`--${name}=`),
    );
    if (!valueName) throw new CliError(`Unknown option: ${arg}.`);
    // A separate value is consumed by argumentValue, not treated as another flag.
    if (arg === `--${valueName}`) index += 1;
  }

  const env = process.env;
  if (args.includes('--list-models')) {
    for (const capability of MODEL_CAPABILITIES) {
      console.log(`${capability.id}\t${configured(capability.id, env) ? 'configured' : 'not-configured'}`);
    }
    return;
  }
  if (!args.includes('--live')) {
    throw new CliError('Refusing to make provider calls without --live. Use --list-models for an offline inspection.');
  }

  const modelIds = parseList(argumentValue(args, 'models')) ??
    MODEL_CAPABILITIES.filter((entry) => configured(entry.id, env)).map((entry) => entry.id);
  if (modelIds.length === 0) {
    throw new CliError('No provider keys are configured. Set a server provider key or pass --models after configuring it.');
  }
  const models = modelIds.map(targetFromId);
  const missing = models.filter((model) => !configured(model.id, env)).map((model) => model.id);
  if (missing.length > 0) {
    throw new CliError(`Selected model(s) have no configured server key: ${missing.join(', ')}.`);
  }

  const subjectFilter = parseList(argumentValue(args, 'subjects'));
  const knownSubjects = new Set<string>(ANSWER_QUALITY_CASES.map((entry) => entry.subject));
  const unknownSubjects = subjectFilter?.filter((subject) => !knownSubjects.has(subject)) ?? [];
  if (unknownSubjects.length > 0) throw new CliError(`Unknown subject(s): ${unknownSubjects.join(', ')}.`);
  let cases = subjectFilter
    ? ANSWER_QUALITY_CASES.filter((entry) => subjectFilter.includes(entry.subject))
    : [...ANSWER_QUALITY_CASES];
  if (cases.length === 0) throw new CliError('The selected subject filter matched no cases.');
  const limit = positiveInteger(argumentValue(args, 'limit'), 'limit', cases.length);
  cases = cases.slice(0, limit);
  const scoresOut = argumentValue(args, 'scores-out');
  if (scoresOut && cases.length !== ANSWER_QUALITY_CASES.length) {
    throw new CliError('--scores-out requires the full 100-case dataset; use a smoke report without it.');
  }
  const concurrency = positiveInteger(argumentValue(args, 'concurrency'), 'concurrency', 1);
  if (concurrency > 4) throw new CliError('--concurrency cannot exceed 4.');
  const timeoutMs = positiveInteger(argumentValue(args, 'timeout-ms'), 'timeout-ms', 120_000);
  const judgeId = argumentValue(args, 'judge');
  const judge = judgeId ? targetFromId(judgeId) : undefined;
  if (judge && !configured(judge.id, env)) {
    throw new CliError(`Judge model has no configured server key: ${judge.id}.`);
  }
  if (judge && models.some((model) => model.id === judge.id)) {
    throw new CliError('The independent judge must differ from every selected candidate model.');
  }

  const generate = createProviderAnswerGenerator({ env });
  const report = await runAnswerQualityBenchmark({
    cases,
    models,
    generate,
    ...(judge ? { judge: { generate, model: judge } } : {}),
    includeAnswers: args.includes('--include-answers'),
    concurrency,
    timeoutMs,
  });
  const output = argumentValue(args, 'output') ?? DEFAULT_OUTPUT;
  if (scoresOut && resolve(scoresOut) === resolve(output)) {
    throw new CliError('--scores-out and --output must be different files.');
  }
  writeJson(output, report);
  if (scoresOut && report.summary.failed > 0) {
    throw new CliError('Refusing to export routing scores from a report with failed runs; inspect the report first.');
  }
  if (scoresOut) writeJson(scoresOut, measuredQualityConfigFromReport(report));
  printSummary(report, output);
  if (scoresOut) console.log(`Routing scores: ${resolve(scoresOut)}`);
  if (report.summary.failed > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  if (error instanceof CliError) {
    console.error(error.message);
    console.error('Use --help for usage.');
  } else {
    // Provider errors can echo request content or credentials. Never print them.
    console.error('Answer-quality benchmark failed with a provider or runtime error.');
  }
  process.exitCode = 1;
});
