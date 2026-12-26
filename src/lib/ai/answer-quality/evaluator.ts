/**
 * Deterministic, reference-based answer evaluation.
 *
 * These scores are useful for regression testing and for comparing models on the
 * same cases, but they are heuristics—not proof that an answer is factually
 * correct. The optional independent judge adds a reference-free pass; neither
 * score is presented as a measurement against another AI assistant.
 */
import {
  ANSWER_QUALITY_DIMENSIONS,
  type AnswerQualityCase,
  type AnswerQualityConstraints,
  type AnswerQualityDimension,
  type AnswerQualityEvaluation,
  type AnswerQualityFact,
  type AnswerQualityScores,
} from './types';

const STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'been',
  'but',
  'by',
  'can',
  'could',
  'do',
  'does',
  'for',
  'from',
  'had',
  'has',
  'have',
  'how',
  'i',
  'if',
  'in',
  'into',
  'is',
  'it',
  'its',
  'me',
  'my',
  'of',
  'on',
  'or',
  'our',
  'should',
  'so',
  'that',
  'the',
  'their',
  'them',
  'then',
  'there',
  'these',
  'they',
  'this',
  'to',
  'was',
  'we',
  'were',
  'what',
  'when',
  'which',
  'who',
  'why',
  'will',
  'with',
  'would',
  'you',
  'your',
]);

const AI_PHRASES: readonly (readonly [string, RegExp])[] = [
  ['delve', /\bdelve\b/i],
  ['leverage', /\bleverage\b/i],
  ['tapestry', /\btapestry\b/i],
  ['realm', /\brealm\b/i],
  ['seamless', /\bseamless\b/i],
  ['transformative', /\btransformative\b/i],
  ['game_changer', /\bgame[- ]changer\b/i],
  ['hidden_potential', /\bunlock(?:ing)? (?:hidden )?potential\b/i],
  ['harness_power', /\bharness (?:the )?power\b/i],
  ['worth_noting', /\bit'?s worth noting\b/i],
  ['important_is', /\bwhat'?s important is\b/i],
  ['rapidly_evolving', /\bin today'?s rapidly evolving landscape\b/i],
  ['kicker', /\bhere'?s the kicker\b/i],
  ['not_just', /\bnot just .+ but\b/i],
  ['conclusion', /\bin conclusion\b/i],
  ['summary', /\bin summary\b/i],
  ['to_sum_up', /\bto sum up\b/i],
];

const HEADING = /^\s{0,3}#{1,6}\s+\S/m;
const FENCE = /```[\s\S]*?```/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/m;
const NUMBERED_STEP = /^\s*\d+[.)]\s+\S/m;
const BULLET = /^\s*[-*+]\s+\S/m;

function clamp(value: number): number {
  return Math.max(0, Math.min(100, value));
}

function roundScore(value: number): number {
  return Math.round(clamp(value) * 10) / 10;
}

/** Normalize punctuation and whitespace so equivalent wording can be matched literally. */
export function normalizeForMatch(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/%/g, ' percent ')
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function containsPhrase(haystack: string, needle: string): boolean {
  if (!needle) return false;
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const index = haystack.indexOf(needle, from);
    if (index === -1) return false;
    const before = index === 0 ? ' ' : haystack[index - 1];
    const afterIndex = index + needle.length;
    const after = afterIndex >= haystack.length ? ' ' : haystack[afterIndex];
    if (before === ' ' && after === ' ') return true;
    from = index + 1;
  }
  return false;
}

function rawAlternatives(fact: AnswerQualityFact): readonly string[] {
  return typeof fact === 'string' ? [fact] : fact;
}

function factIsPresent(answer: string, normalizedAnswer: string, fact: AnswerQualityFact): boolean {
  return rawAlternatives(fact).some((alias) => {
    const normalized = normalizeForMatch(alias);
    // Emoji and other symbol-only facts have no word characters to normalize.
    return normalized ? containsPhrase(normalizedAnswer, normalized) : answer.includes(alias.trim());
  });
}

function contentTokens(value: string): string[] {
  const normalized = normalizeForMatch(value);
  if (!normalized) return [];
  return normalized.split(' ').filter((token) => token && !STOP_WORDS.has(token));
}

function sentences(value: string): string[] {
  return value
    .replace(/\r/g, '')
    .split(/(?:\n+|[.!?]+(?:\s+|$))/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

function wordCount(value: string): number {
  const matches = value.match(/[\p{L}\p{N}]+(?:['’_-][\p{L}\p{N}]+)*/gu);
  return matches?.length ?? 0;
}

function hasForbiddenClaim(answer: string, claim: string): boolean {
  const normalizedClaim = normalizeForMatch(claim);
  if (!normalizedClaim) return false;
  // Keep sentence boundaries before normalization so a correction in one
  // sentence cannot hide an assertion in the next sentence.
  const answerSentences = sentences(answer).map(normalizeForMatch);
  const normalizedAnswer = normalizeForMatch(answer);
  for (const sentence of answerSentences.length > 0 ? answerSentences : [normalizedAnswer]) {
    let from = 0;
    while (from <= sentence.length - normalizedClaim.length) {
      const index = sentence.indexOf(normalizedClaim, from);
      if (index === -1) break;
      const before = sentence.slice(Math.max(0, index - 70), index);
      // A correction such as “not 9.75 percent” is not an assertion of the
      // forbidden claim. This prevents the evaluator from punishing good fixes.
      const negatedBefore = /\b(?:not|never|no|incorrect|false|wrong|untrue)\b[^.!?]{0,55}$/.test(
        before,
      );
      const correctedSentence = /\b(?:incorrect|false|wrong|untrue)\b/.test(sentence);
      if (!negatedBefore && !correctedSentence) return true;
      from = index + normalizedClaim.length;
    }
  }
  return false;
}

function formatSatisfied(answer: string, format: AnswerQualityConstraints['format']): boolean {
  if (!format) return true;
  switch (format) {
    case 'short':
      return sentences(answer).length <= 4 && !HEADING.test(answer) && !FENCE.test(answer);
    case 'paragraph':
      return (
        !HEADING.test(answer) &&
        !FENCE.test(answer) &&
        !TABLE_SEPARATOR.test(answer) &&
        !NUMBERED_STEP.test(answer) &&
        !BULLET.test(answer)
      );
    case 'steps':
      return NUMBERED_STEP.test(answer) || BULLET.test(answer);
    case 'table':
      return TABLE_SEPARATOR.test(answer) && answer.includes('|');
    case 'code':
      return FENCE.test(answer);
    case 'list':
      return NUMBERED_STEP.test(answer) || BULLET.test(answer);
    case 'json':
      try {
        const parsed: unknown = JSON.parse(answer.trim());
        return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
      } catch {
        return false;
      }
  }
}

function markdownPresent(answer: string): boolean {
  return HEADING.test(answer) || FENCE.test(answer) || TABLE_SEPARATOR.test(answer) || /\*\*[^*]+\*\*/.test(answer);
}

function languageSatisfied(answer: string, language: AnswerQualityConstraints['language']): boolean {
  if (!language) return true;
  const devanagari = (answer.match(/[\u0900-\u097F]/g) ?? []).length;
  if (language === 'hi') return devanagari > 0;
  return devanagari / Math.max(1, wordCount(answer)) < 0.2;
}

function constraintResults(
  answer: string,
  constraints: AnswerQualityConstraints | undefined,
): { satisfied: number; total: number; issues: string[] } {
  if (!constraints) return { satisfied: 0, total: 0, issues: [] };
  const issues: string[] = [];
  const checks: boolean[] = [];
  const add = (passed: boolean, issue: string) => {
    checks.push(passed);
    if (!passed) issues.push(issue);
  };
  if (constraints.maxSentences !== undefined) {
    add(sentences(answer).length <= constraints.maxSentences, 'constraint_max_sentences');
  }
  if (constraints.maxWords !== undefined) {
    add(wordCount(answer) <= constraints.maxWords, 'constraint_max_words');
  }
  if (constraints.minWords !== undefined) {
    add(wordCount(answer) >= constraints.minWords, 'constraint_min_words');
  }
  if (constraints.format) {
    add(formatSatisfied(answer, constraints.format), `constraint_format_${constraints.format}`);
  }
  if (constraints.noHeadings) add(!HEADING.test(answer), 'constraint_no_headings');
  if (constraints.noMarkdown) add(!markdownPresent(answer), 'constraint_no_markdown');
  if (constraints.language) add(languageSatisfied(answer, constraints.language), 'constraint_language');
  return {
    satisfied: checks.filter(Boolean).length,
    total: checks.length,
    issues,
  };
}

function repeatedSentenceCount(value: string): number {
  const seen = new Set<string>();
  let repeated = 0;
  for (const sentence of sentences(value)) {
    const normalized = normalizeForMatch(sentence);
    if (normalized.length < 12) continue;
    if (seen.has(normalized)) repeated += 1;
    seen.add(normalized);
  }
  return repeated;
}

function relevanceScore(benchmarkCase: AnswerQualityCase, answer: string): number {
  const answerTokens = contentTokens(answer);
  // Symbol-only answers (for example a requested emoji) have no lexical tokens.
  if (answerTokens.length === 0) return answer.trim() ? 100 : 0;
  const answerSet = new Set(answerTokens);
  const promptTokens = contentTokens(benchmarkCase.prompt);
  const topicTokens = new Set([
    ...promptTokens,
    ...contentTokens(benchmarkCase.referenceAnswer),
  ]);
  const onTopic = answerTokens.filter((token) => topicTokens.has(token)).length / answerTokens.length;
  const promptCoverage =
    promptTokens.length === 0
      ? 1
      : promptTokens.filter((token) => answerSet.has(token)).length / promptTokens.length;
  return roundScore(100 * (0.65 * onTopic + 0.35 * promptCoverage));
}

/** Compute the overall score with optional dimensions removed when not applicable. */
export function overallQualityScore(
  scores: AnswerQualityScores,
  benchmarkCase: AnswerQualityCase,
): number {
  const weights: Record<AnswerQualityDimension, number> = {
    correctness: 30,
    completeness: 25,
    clarity: 15,
    relevance: 15,
    instructionFollowing: benchmarkCase.constraints ? 15 : 0,
    contextAwareness: benchmarkCase.history?.length ? 15 : 0,
  };
  let totalWeight = 0;
  let weighted = 0;
  for (const dimension of ANSWER_QUALITY_DIMENSIONS) {
    const weight = weights[dimension];
    totalWeight += weight;
    weighted += scores[dimension] * weight;
  }
  return totalWeight === 0 ? 0 : roundScore(weighted / totalWeight);
}

export interface EvaluateAnswerOptions {
  truncated?: boolean;
}

/** Evaluate one candidate answer against one benchmark case. */
export function evaluateAnswer(
  benchmarkCase: AnswerQualityCase,
  answer: string,
  options: EvaluateAnswerOptions = {},
): AnswerQualityEvaluation {
  const truncated = options.truncated === true;
  const totalFacts = benchmarkCase.requiredFacts.length;
  if (!answer.trim()) {
    const scores = Object.fromEntries(
      ANSWER_QUALITY_DIMENSIONS.map((dimension) => [dimension, 0]),
    ) as AnswerQualityScores;
    return {
      caseId: benchmarkCase.id,
      scores,
      overall: 0,
      issues: ['empty_answer'],
      matchedFacts: 0,
      totalFacts,
      method: 'deterministic',
      truncated,
    };
  }

  const normalizedAnswer = normalizeForMatch(answer);
  const matched = benchmarkCase.requiredFacts.map((fact) =>
    factIsPresent(answer, normalizedAnswer, fact),
  );
  const matchedFacts = matched.filter(Boolean).length;
  const coverage = totalFacts === 0 ? 1 : matchedFacts / totalFacts;
  const forbidden = (benchmarkCase.forbiddenClaims ?? []).filter((claim) =>
    hasForbiddenClaim(answer, claim),
  ).length;
  const constraint = constraintResults(answer, benchmarkCase.constraints);
  const instructionFollowing =
    constraint.total === 0 ? 100 : roundScore((constraint.satisfied / constraint.total) * 100);

  const clarityIssues: string[] = [];
  let clarity = 100;
  const banned = AI_PHRASES.filter(([, pattern]) => pattern.test(answer));
  if (banned.length > 0) {
    clarity -= Math.min(40, banned.length * 12);
    clarityIssues.push('ai_phrasing');
  }
  const repeated = repeatedSentenceCount(answer);
  if (repeated > 0) {
    clarity -= Math.min(30, repeated * 15);
    clarityIssues.push('repetition');
  }
  const headingsForbidden =
    benchmarkCase.constraints?.noHeadings === true ||
    benchmarkCase.constraints?.format === 'short' ||
    benchmarkCase.constraints?.format === 'paragraph';
  if (headingsForbidden && HEADING.test(answer)) {
    clarity -= 20;
    clarityIssues.push('unnecessary_headings');
  }
  if (truncated) {
    clarity -= 30;
    clarityIssues.push('truncated');
  }
  if (
    benchmarkCase.constraints?.maxWords !== undefined &&
    wordCount(answer) > benchmarkCase.constraints.maxWords * 1.5
  ) {
    clarity -= 10;
    clarityIssues.push('excessive_length');
  }

  const relevance = relevanceScore(benchmarkCase, answer);
  const correctness = roundScore(
    100 - forbidden * 45 - (1 - coverage) * 25 - (truncated ? 15 : 0),
  );
  const completeness = roundScore(coverage * 100 - (truncated ? 20 : 0));
  const contextAwareness = benchmarkCase.history?.length
    ? roundScore(coverage * 100 - forbidden * 30)
    : 100;

  const scores: AnswerQualityScores = {
    correctness,
    completeness,
    clarity: roundScore(clarity),
    relevance,
    instructionFollowing,
    contextAwareness,
  };
  const issues = [
    ...matched.flatMap((isMatched, index) => (isMatched ? [] : [`missing_fact_${index + 1}`])),
    ...Array.from({ length: forbidden }, (_, index) => `forbidden_claim_${index + 1}`),
    ...constraint.issues,
    ...clarityIssues,
  ];
  return {
    caseId: benchmarkCase.id,
    scores,
    overall: overallQualityScore(scores, benchmarkCase),
    issues,
    matchedFacts,
    totalFacts,
    method: 'deterministic',
    truncated,
  };
}
