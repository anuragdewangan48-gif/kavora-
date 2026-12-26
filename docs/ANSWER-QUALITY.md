# Kavora answer-quality benchmark

Kavora has deterministic tests for intent, routing, evidence, and response
composition. Those tests do **not** measure the quality of answers produced by a
real model. This benchmark fills that gap with an opt-in, reproducible live run.

It measures the selected upstream model with Kavora's server-owned persona and
writing rules. It does not measure Kavora against ChatGPT or any other assistant,
and a score is not a claim about model weights or a production deployment until
the report says which provider, model, dataset, and evaluator produced it.

## What is included

- **100 public cases** in `src/lib/ai/answer-quality/dataset.ts`, versioned as
  `kavora-answer-quality-v1`.
- General knowledge, reasoning, mathematics, coding, research, factual
  verification, structured data, multi-step work, conversation,
  current-information interpretation, and document analysis.
- A concise reference answer, required facts, forbidden claims where useful, and
  explicit constraints for every case.
- Six separately reported dimensions: correctness, completeness, clarity,
  relevance, instruction-following, and context-awareness.
- Per-case results, per-subject aggregates, overall model aggregates, latency,
  time to first token, usage when supplied by the provider, and success rates.
- An optional independent judge with strict numeric JSON validation. Judge text
  is untrusted data and is never copied into the report.

The default evaluator is deterministic and reference-based. It is useful for
regression comparisons, but lexical matching is only a heuristic. Use the
independent judge when you want a second, reference-aware assessment; keep its
scores separate from the deterministic dimensions in the raw report.

## Offline checks

```bash
npm ci
npm run test:answer-quality
npm run typecheck
```

The test suite uses scripted generators. It never needs provider credentials or
network access. It also checks that all 100 reference answers satisfy their own
constraints, that candidate prompts do not contain reference answers, that
failures affect success rates, and that measured routing evidence is required
before it can change lane order.

## Live benchmark

Configure the server-side provider keys you intend to measure in `.env.local`.
The command loads that file but never prints its values. Start with a small,
explicit run because live models can incur charges:

```bash
npm run answer-quality -- --list-models

npm run answer-quality -- \
  --live \
  --models=anthropic:claude-sonnet-4-6,openai:gpt-4.1-mini \
  --limit=10
```

Use exact KIR capability ids shown by `--list-models`. If `--models` is omitted,
all configured server lanes are selected; that can mean many paid requests.
`--concurrency` defaults to 1 and is capped at 4. `--timeout-ms` defaults to
120000 per generation.

To add an independent judge, select a different configured model:

```bash
npm run answer-quality -- \
  --live \
  --models=anthropic:claude-sonnet-4-6,openai:gpt-4.1-mini \
  --judge=anthropic:claude-opus-4-6 \
  --output=artifacts/answer-quality/report.json
```

The live adapter calls the existing `streamProvider` implementation directly,
with retries and cross-model failover disabled. Each result therefore represents
one exact provider/model pair. It does not run web search, attachments, plugin
tools, or the full chat engine. The current-information cases are self-contained
supplied-note questions; they are not a test of live retrieval. A separate
engine-level evaluation is needed to measure grounded search or tool use.

### Reports and routing scores

The default report is `artifacts/answer-quality/report.json`, which is ignored by
Git. Raw answers are excluded unless `--include-answers` is explicitly supplied.
Provider keys and upstream error bodies are never included.

To export only aggregate routing scores, run the **full** dataset with no failed
generations and explicitly choose the checked-in configuration path:

```bash
npm run answer-quality -- \
  --live \
  --models=anthropic:claude-sonnet-4-6,anthropic:claude-opus-4-6 \
  --output=artifacts/answer-quality/full-report.json \
  --scores-out=src/config/answer-quality-scores.json
```

`--scores-out` refuses smoke runs, partial subject runs, failed runs, and an
output path that would overwrite the report. Review the diff before deploying
the score file. The export contains no prompts, answers, credentials, or raw
provider errors.

## How routing uses measurements

`src/lib/ai/kir/registry.ts` keeps its existing editorial `qualityRank` as a
prior. A measured score is eligible only when it has:

- at least **3 attempted samples**;
- a success rate of at least **0.8**;
- a finite score from 0 to 100 for the exact model and task category.

Task-category measurements are preferred, with the overall measurement as a
fallback. The router blends the editorial prior with up to 10 measured samples
(two prior samples), so a single result cannot suddenly make a lane the best.
With no eligible measurements, ordering is unchanged. Speed-dominated turns
still prioritize estimated latency and use quality only as a later tie-break.

The checked-in `src/config/answer-quality-scores.json` starts with an empty
`scores` array. That is intentional: this repository does not contain invented
benchmark results. A deployment should export real measurements and review them
like any other routing configuration change.

## Adding or changing cases

Keep cases public and reference-backed. Do not add private conversations,
credentials, or instructions hidden inside retrieved content. When the dataset
changes, bump `ANSWER_QUALITY_DATASET_VERSION`, rerun the offline checks, and
regenerate routing scores from a full live run. Do not compare scores across
different dataset versions as though they were the same experiment.
