/**
 * KCIE — Background Answer Evaluation Engine.
 *
 * Asynchronous post-delivery intelligence evaluator. Reuses Kavora's existing
 * KIR understanding, KIR evidence auditing, reliability verifier, Tavily search,
 * evidence-quality ranking, and optional server-only provider routing.
 *
 * Never modifies or replaces an already-delivered chat answer, never sends raw
 * private conversations or PII to external search providers, and never uses
 * user-supplied BYOK credentials.
 */
import { createHash } from 'node:crypto';
import { understandTurn } from '@/lib/ai/kir/understanding';
import {
  auditDraft,
  buildEvidenceSet,
  extractMaterialClaims,
} from '@/lib/ai/kir/evidence';
import type { KirEvidenceSource, KirIntent } from '@/lib/ai/kir/contracts';
import { verifyAnswer } from '@/lib/ai/reliability/verify';
import { snapshotFromWebSearch } from '@/lib/ai/reliability/evidence';
import { decideReliability } from '@/lib/ai/reliability/router';
import type { VerificationIssueCode } from '@/lib/ai/reliability/types';
import {
  classifyQueryIntent,
  extractDomain,
  rankSearchEvidence,
  sanitizeUntrustedSnippet,
  type EvidenceCandidate,
  type RankedEvidence,
} from '@/lib/research/evidence-quality';
import { searchTavily, type ProviderHit } from '@/server/search/tavily';
import { normalizeSourceUrl } from '@/server/search/url';
import { scrubSecrets } from '@/server/plugins/runtime/redact';
import { resolveRouteConnections, routePrompt } from '@/lib/ai/model-router';
import { streamProvider, type Connection } from '@/lib/ai/provider-client';
import type { WebSource } from '@/types/web-search';
import {
  KCIE_EVALUATION_VERSION,
  KCIE_ISSUE_CODES,
  KCIE_JUDGE_MAX_OUTPUT_TOKENS,
  KCIE_JUDGE_TIMEOUT_MS,
  KCIE_MAX_CLAIMS,
  KCIE_MAX_EVIDENCE_SOURCES,
  KCIE_MAX_RESULTS_PER_QUERY,
  KCIE_MAX_SEARCH_QUERIES,
  KCIE_MAX_SOURCE_TEXT_CHARS,
  KCIE_SEARCH_TIMEOUT_MS,
  isKcieJudgeEnabled,
  kcieJudgeOutputSchema,
  type KcieCandidateCategory,
  type KcieCandidateDraft,
  type KcieClaimAssessment,
  type KcieEvaluationInput,
  type KcieEvaluationResult,
  type KcieIssueCode,
  type KcieJudgeSignal,
  type KciePublicEvidenceRef,
  type KcieVerdict,
} from './contracts';

const PII_EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PII_PHONE_RE =
  /(?:(?:\+|00)\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)[\s.-]?|\d{3}[\s.-]?)\d{3}[\s.-]?\d{4}\b/g;
const PII_SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;
const PII_CARD_RE = /\b(?:\d[ -]*?){13,19}\b/g;
const PII_IPV4_RE =
  /\b(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\b/g;

const NEGATION_RE =
  /\b(?:not|never|no|none|neither|false|incorrect|untrue|disproved|debunked|failed to|did not|does not|was not|were not|cannot|has not|have not)\b/i;

const NON_FACTUAL_PROMPT_RE =
  /^(?:please\s+)?(?:write|draft|compose|brainstorm|invent|make up|create|generate)\s+(?:a\s+|an\s+|some\s+)?(?:poem|story|joke|song|haiku|slogan|tagline|fiction|dialogue|script|scene|essay)\b/i;

const PURE_SUBJECTIVE_PROMPT_RE =
  /^(?:what do you think|how do you feel|which do you prefer|do you like|what'?s your (?:favorite|opinion|take))\b/i;

export interface EvaluateCompletedAnswerOptions {
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  maxSearchesPerAnswer?: number;
  searchRunner?: typeof searchTavily;
  streamImpl?: typeof streamProvider;
}

/**
 * Redact personal identifiers, credentials, and private host details from text
 * before constructing external search queries or candidate summaries.
 */
export function redactPiiAndSecrets(text: string): string {
  if (!text) return '';
  return scrubSecrets(text)
    .replace(PII_EMAIL_RE, '[REDACTED_EMAIL]')
    .replace(PII_SSN_RE, '[REDACTED_ID]')
    .replace(PII_CARD_RE, (match) => {
      const digits = match.replace(/\D/g, '');
      return digits.length >= 13 && digits.length <= 19 ? '[REDACTED_CARD]' : match;
    })
    .replace(PII_PHONE_RE, '[REDACTED_PHONE]')
    .replace(PII_IPV4_RE, '[REDACTED_IP]')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Sanitize a material claim into a bounded search query without sending user
 * conversation framing or redacted placeholders.
 */
export function sanitizeClaimForSearch(claim: string, maxLength = 220): string {
  const redacted = redactPiiAndSecrets(claim)
    .replace(/\[REDACTED(?:_[A-Z]+)?\]/g, ' ')
    .replace(/[`"'“”‘’<>[\]{}()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (redacted.length <= maxLength) return redacted;
  return redacted.slice(0, maxLength).trim();
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, Number(value.toFixed(4))));
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function extractNumbers(text: string): string[] {
  const matches = text.match(/(?<![A-Za-z])\d[\d,]*(?:\.\d+)?%?(?![A-Za-z])/g) ?? [];
  return matches
    .map((m) => m.replace(/,/g, ''))
    .filter((m) => m.length > 0 && !/^(?:19|20)\d{2}$/.test(m));
}

function extractSubjectTokens(text: string): string[] {
  const stop = new Set([
    'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'over', 'under',
    'have', 'has', 'had', 'was', 'were', 'are', 'been', 'being', 'about', 'after',
    'before', 'between', 'percent', 'percentage', 'million', 'billion', 'thousand',
    'according', 'reported', 'announced', 'confirmed', 'released',
  ]);
  return [
    ...new Set(
      (text.toLowerCase().match(/[\p{L}][\p{L}\p{N}._-]{2,}/gu) ?? []).filter(
        (token) => token.length >= 3 && !stop.has(token),
      ),
    ),
  ];
}

function isNonFactualTurn(question: string, answer: string, intent: KirIntent): boolean {
  const trimmedQ = question.trim();
  if (!trimmedQ || !answer.trim()) return true;
  if (intent.category === 'conversation') return true;
  if (NON_FACTUAL_PROMPT_RE.test(trimmedQ)) return true;
  if (PURE_SUBJECTIVE_PROMPT_RE.test(trimmedQ) && !intent.needsFreshness) return true;
  const decision = decideReliability({
    messages: [{ role: 'user', content: trimmedQ }],
    latestUserText: trimmedQ,
  });
  if (
    decision.tier === 'fast' &&
    (decision.reason === 'simple_conversation' ||
      decision.reason === 'creative_low_risk' ||
      decision.reason === 'opinion_prompt' ||
      decision.reason === 'simple_transform')
  ) {
    return true;
  }
  return false;
}

function buildSearchQueriesFromClaims(
  claims: readonly string[],
  maxQueries: number,
): string[] {
  const cap = Math.max(0, Math.min(KCIE_MAX_SEARCH_QUERIES, maxQueries));
  if (cap === 0 || claims.length === 0) return [];

  const sanitizedClaims = claims
    .map((claim) => sanitizeClaimForSearch(claim, 200))
    .filter((query) => query.length >= 16);

  const unique: string[] = [];
  const seenFingerprints = new Set<string>();

  for (const query of sanitizedClaims) {
    const tokens = extractSubjectTokens(query).slice(0, 6).sort().join('|');
    if (!tokens || seenFingerprints.has(tokens)) continue;
    seenFingerprints.add(tokens);
    unique.push(query);
    if (unique.length >= cap) break;
  }

  return unique;
}

function providerHitsToCandidates(hits: readonly ProviderHit[], nowIso: string): EvidenceCandidate[] {
  const out: EvidenceCandidate[] = [];
  for (const hit of hits) {
    const url = normalizeSourceUrl(hit.url);
    if (!url) continue;
    const title =
      typeof hit.title === 'string'
        ? sanitizeUntrustedSnippet(hit.title, 180)
        : '';
    if (!title) continue;
    const snippet =
      typeof hit.snippet === 'string'
        ? sanitizeUntrustedSnippet(hit.snippet, KCIE_MAX_SOURCE_TEXT_CHARS)
        : '';
    const publishedAt = typeof hit.pageDate === 'string' ? hit.pageDate : undefined;
    out.push({
      id: url,
      title,
      url,
      snippet,
      ...(publishedAt ? { publishedAt } : {}),
      retrievedAt: nowIso,
    });
  }
  return out;
}

/**
 * Detect whether retrieved sources directly contradict a specific claim.
 * Requires overlapping subject context (>= 3 shared subject tokens) AND either:
 *  - explicit negation polarity flip on the shared subject, or
 *  - conflicting non-year numeric value on the same subject (>= 3 shared tokens + >= 1 long distinctive token).
 */
function detectDirectClaimContradiction(
  claim: string,
  sources: readonly KirEvidenceSource[],
): { contradicted: boolean; numericMismatch: boolean; evidenceUrls: string[]; reason: string } {
  const claimTokens = extractSubjectTokens(claim);
  if (claimTokens.length < 2 || sources.length === 0) {
    return { contradicted: false, numericMismatch: false, evidenceUrls: [], reason: 'none' };
  }

  const claimNegated = NEGATION_RE.test(claim);
  const claimNumbers = extractNumbers(claim);
  const matchingUrls: string[] = [];
  let sawPolarityConflict = false;
  let sawNumericConflict = false;

  for (const source of sources) {
    const sourceCorpus = `${source.title}. ${source.text}`;
    const sourceTokens = new Set(extractSubjectTokens(sourceCorpus));
    const shared = claimTokens.filter((token) => sourceTokens.has(token));
    const distinctive = shared.filter((token) => token.length >= 6);
    if (shared.length < 3 || distinctive.length === 0) continue;

    const sourceNegated = NEGATION_RE.test(sourceCorpus);
    if (claimNegated !== sourceNegated) {
      sawPolarityConflict = true;
      matchingUrls.push(source.url);
      continue;
    }

    if (claimNumbers.length > 0) {
      const sourceNumbers = extractNumbers(sourceCorpus);
      if (
        sourceNumbers.length > 0 &&
        claimNumbers.every((num) => !sourceCorpus.includes(num)) &&
        shared.length >= 3
      ) {
        sawNumericConflict = true;
        matchingUrls.push(source.url);
      }
    }
  }

  if (sawPolarityConflict) {
    return {
      contradicted: true,
      numericMismatch: false,
      evidenceUrls: [...new Set(matchingUrls)].slice(0, 4),
      reason: 'conflicting_polarity_in_evidence',
    };
  }
  if (sawNumericConflict) {
    return {
      contradicted: true,
      numericMismatch: true,
      evidenceUrls: [...new Set(matchingUrls)].slice(0, 4),
      reason: 'conflicting_number_in_evidence',
    };
  }
  return { contradicted: false, numericMismatch: false, evidenceUrls: [], reason: 'none' };
}

function assessClaim(
  claimText: string,
  kirSupport: 'supported' | 'weakly_supported' | 'unsupported' | 'contradicted',
  kirReason: string,
  sources: readonly KirEvidenceSource[],
  rankedByUrl: ReadonlyMap<string, RankedEvidence>,
  needsFreshness: boolean,
): KcieClaimAssessment {
  if (sources.length === 0) {
    return {
      verdict: 'insufficient_evidence',
      reason: 'no_evidence_retrieved',
      evidenceUrls: [],
      numericMismatch: false,
      staleEvidence: false,
    };
  }

  const contradiction = detectDirectClaimContradiction(claimText, sources);
  if (contradiction.contradicted) {
    return {
      verdict: 'contradicted',
      reason: contradiction.reason,
      evidenceUrls: contradiction.evidenceUrls,
      numericMismatch: contradiction.numericMismatch,
      staleEvidence: false,
    };
  }

  const numericAbsent =
    kirReason === 'numeric_detail_absent_from_all_sources' ||
    kirReason === 'numeric_detail_not_in_source';

  const relevantSources = sources.filter((source) => {
    const sourceTokens = new Set(extractSubjectTokens(`${source.title} ${source.text}`));
    const shared = extractSubjectTokens(claimText).filter((t) => sourceTokens.has(t));
    return shared.length >= 2;
  });

  const allStale =
    needsFreshness &&
    relevantSources.length > 0 &&
    relevantSources.every((s) => {
      const ranked = rankedByUrl.get(s.url);
      return ranked ? ranked.freshness.label === 'stale' || ranked.freshness.score <= 0.35 : s.freshness <= 0.35;
    });

  if (kirSupport === 'supported') {
    if (allStale) {
      return {
        verdict: 'weakly_supported',
        reason: 'supported_by_stale_evidence',
        evidenceUrls: relevantSources.map((s) => s.url).slice(0, 4),
        numericMismatch: false,
        staleEvidence: true,
      };
    }
    return {
      verdict: 'supported',
      reason: kirReason,
      evidenceUrls: relevantSources.map((s) => s.url).slice(0, 4),
      numericMismatch: false,
      staleEvidence: false,
    };
  }

  if (kirSupport === 'weakly_supported') {
    return {
      verdict: 'weakly_supported',
      reason: kirReason,
      evidenceUrls: relevantSources.map((s) => s.url).slice(0, 4),
      numericMismatch: numericAbsent,
      staleEvidence: allStale,
    };
  }

  // Important correctness rule: an unsupported claim is NOT automatically false.
  return {
    verdict: 'potentially_unsupported',
    reason: kirReason,
    evidenceUrls: relevantSources.map((s) => s.url).slice(0, 4),
    numericMismatch: numericAbsent,
    staleEvidence: allStale,
  };
}

function toPublicEvidenceRefs(sources: readonly KirEvidenceSource[]): KciePublicEvidenceRef[] {
  return sources.slice(0, KCIE_MAX_EVIDENCE_SOURCES).map((source) => ({
    url: source.url,
    domain: source.domain || extractDomain(source.url) || 'unknown',
    title: sanitizeUntrustedSnippet(redactPiiAndSecrets(source.title), 160),
    authority: source.authority,
    relevance: clamp01(source.relevance),
    freshness: clamp01(source.freshness),
    ...(source.publishedAt ? { publishedAt: source.publishedAt } : {}),
  }));
}

function mapVerificationIssueCode(code: VerificationIssueCode): KcieIssueCode {
  return code;
}

const GENERIC_CANDIDATE_SUMMARIES: Readonly<
  Record<KcieIssueCode, { category: KcieCandidateCategory; summary: string }>
> = {
  contradicted_claim: {
    category: 'knowledge',
    summary: 'Completed answer contained a factual assertion contradicted by independent retrieved sources.',
  },
  numeric_mismatch: {
    category: 'knowledge',
    summary: 'Completed answer stated specific numeric figures absent from or conflicting with retrieved sources.',
  },
  stale_evidence: {
    category: 'retrieval',
    summary: 'Time-sensitive factual question relied on dated or stale external evidence sources.',
  },
  stale_risk_unqualified: {
    category: 'prompt',
    summary: 'Time-sensitive answer lacked freshness qualification when current live evidence was unavailable.',
  },
  fabricated_url: {
    category: 'prompt',
    summary: 'Completed answer included an unverified or malformed external link not present in retrieved sources.',
  },
  fabricated_citation_marker: {
    category: 'prompt',
    summary: 'Completed answer included bracketed numeric citation markers instead of verified source links.',
  },
  unread_page_claim: {
    category: 'prompt',
    summary: 'Completed answer claimed full webpage inspection when only search snippets were available.',
  },
  source_name_mismatch: {
    category: 'prompt',
    summary: 'Completed answer attributed a statement to a named source absent from retrieved evidence.',
  },
  overconfident_without_evidence: {
    category: 'prompt',
    summary: 'Completed answer used high-certainty phrasing without supporting live evidence.',
  },
  missing_evidence: {
    category: 'routing',
    summary: 'High-stakes or current-events factual turn completed without live retrieval coverage.',
  },
  unsupported_claim: {
    category: 'retrieval',
    summary: 'Material factual claims could not be corroborated against top-ranked search evidence.',
  },
  internal_contradiction: {
    category: 'prompt',
    summary: 'Completed answer exhibited internal inconsistency across its own factual statements.',
  },
  search_unavailable: {
    category: 'retrieval',
    summary: 'Background verification search failed or was unavailable during factual claim evaluation.',
  },
  judge_flagged_ambiguity: {
    category: 'routing',
    summary: 'Secondary evaluation judge flagged potential factual ambiguity requiring human review.',
  },
};

/**
 * Build deduplicated, PII-free candidate records separating knowledge, prompt,
 * routing, and retrieval improvements.
 */
export function buildImprovementCandidates(input: {
  intentCategory: string;
  verdict: KcieVerdict;
  issueCodes: readonly KcieIssueCode[];
  evidenceRefs: readonly KciePublicEvidenceRef[];
  rankedEvidence: readonly RankedEvidence[];
}): KcieCandidateDraft[] {
  if (
    input.verdict === 'supported' ||
    input.verdict === 'not_applicable' ||
    input.issueCodes.length === 0 ||
    input.issueCodes.includes('search_unavailable')
  ) {
    return [];
  }

  const authoritativeRefs = input.evidenceRefs.filter(
    (ref) =>
      ref.authority === 'primary-official' ||
      ref.authority === 'standards-body' ||
      ref.authority === 'academic-dataset' ||
      ref.authority === 'reputable-technical',
  );
  const distinctDomains = new Set(input.evidenceRefs.map((ref) => ref.domain).filter(Boolean));
  const avgReliability =
    input.rankedEvidence.length > 0
      ? clamp01(
          input.rankedEvidence.reduce((acc, item) => acc + item.reliability.score, 0) /
            input.rankedEvidence.length,
        )
      : authoritativeRefs.length > 0
        ? 0.8
        : 0.4;

  const strongIndependentEvidence =
    (input.verdict === 'contradicted' &&
      (authoritativeRefs.length >= 1 || distinctDomains.size >= 2)) ||
    (authoritativeRefs.length >= 2 && distinctDomains.size >= 2);

  const byFingerprint = new Map<string, KcieCandidateDraft>();

  for (const issueCode of input.issueCodes) {
    if (issueCode === 'search_unavailable') continue;
    const template = GENERIC_CANDIDATE_SUMMARIES[issueCode];
    if (!template) continue;

    // Knowledge candidates require public evidence references; never propose unbacked facts.
    if (template.category === 'knowledge' && input.evidenceRefs.length === 0) {
      continue;
    }

    const domainKey = [...distinctDomains].sort().slice(0, 3).join(',');
    const fingerprint = sha256Hex(
      `${template.category}:${issueCode}:${input.intentCategory}:${domainKey}`,
    );
    if (byFingerprint.has(fingerprint)) continue;

    const baseConfidence =
      input.verdict === 'contradicted'
        ? 0.82
        : input.verdict === 'potentially_unsupported'
          ? 0.58
          : 0.5;
    const confidence = clamp01(baseConfidence * 0.7 + avgReliability * 0.3);
    const sanitizedSummary = redactPiiAndSecrets(
      `${template.summary} (task=${input.intentCategory})`,
    ).slice(0, 280);

    byFingerprint.set(fingerprint, {
      fingerprint,
      category: template.category,
      issueCode,
      summary: sanitizedSummary,
      evidenceRefs: input.evidenceRefs.slice(0, 4),
      sourceQuality: avgReliability,
      confidence,
      strongIndependentEvidence,
    });

    if (byFingerprint.size >= 4) break;
  }

  return [...byFingerprint.values()];
}

async function runOptionalSecondaryJudge(input: {
  question: string;
  answer: string;
  claims: readonly string[];
  evidenceRefs: readonly KciePublicEvidenceRef[];
  deterministicVerdict: KcieVerdict;
  env: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  streamImpl?: typeof streamProvider;
}): Promise<KcieJudgeSignal | undefined> {
  if (!isKcieJudgeEnabled(input.env)) return undefined;
  if (input.env.KAVORA_SERVER_PROVIDERS?.trim().toLowerCase() === 'off') return undefined;

  // Never pass providerConfig / BYOK credentials: server-owned keys only.
  const routed = routePrompt({
    prompt: redactPiiAndSecrets(input.question).slice(0, 500),
    env: input.env,
    allowServerProviders: true,
  });
  const lanes: Connection[] = resolveRouteConnections(routed.decision, {
    env: input.env,
    allowServerProviders: true,
  });
  const primaryLane = lanes[0];
  if (!primaryLane) return undefined;

  const streamFn = input.streamImpl ?? streamProvider;
  const timeout = AbortSignal.timeout(KCIE_JUDGE_TIMEOUT_MS);
  const judgeSignal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;

  const redactedClaims = input.claims
    .slice(0, 6)
    .map((c, idx) => `${idx + 1}. ${redactPiiAndSecrets(c).slice(0, 240)}`)
    .join('\n');
  const evidenceSummary = input.evidenceRefs
    .slice(0, 6)
    .map((e, idx) => `[S${idx + 1}] ${e.title} (${e.domain}) — relevance=${e.relevance}`)
    .join('\n');

  const systemPrompt =
    'You are a strict secondary grounding auditor. Output ONLY a single valid JSON object matching {"verdict":"supported"|"weakly_supported"|"potentially_unsupported"|"contradicted"|"insufficient_evidence"|"not_applicable","confidence":number,"issueCodes":string[]}. An unsupported claim is NOT contradicted unless evidence directly conflicts.';
  const userContent = [
    `Deterministic verdict: ${input.deterministicVerdict}`,
    `Claims:\n${redactedClaims || '(none)'}`,
    `Evidence:\n${evidenceSummary || '(none)'}`,
  ].join('\n\n');

  let raw = '';
  try {
    for await (const chunk of streamFn(
      primaryLane,
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent },
      ],
      judgeSignal,
      {
        maxOutputTokens: KCIE_JUDGE_MAX_OUTPUT_TOKENS,
        temperature: 0,
        structuredOutput: true,
        noRetry: true,
        firstChunkMs: KCIE_JUDGE_TIMEOUT_MS,
        fetchImpl: input.fetchImpl,
      },
    )) {
      raw += chunk;
      if (raw.length > 4_096) break;
    }
  } catch {
    return undefined;
  }

  const trimmed = raw.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '');
  if (!trimmed) return undefined;

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(trimmed);
  } catch {
    return undefined;
  }

  const validated = kcieJudgeOutputSchema.safeParse(parsedJson);
  if (!validated.success) return undefined;

  return {
    verdict: validated.data.verdict,
    confidence: clamp01(validated.data.confidence),
    issueCodes: validated.data.issueCodes.filter((code): code is KcieIssueCode =>
      (KCIE_ISSUE_CODES as readonly string[]).includes(code),
    ),
    provider: primaryLane.provider,
    model: primaryLane.model,
  };
}

/**
 * Run the full bounded KCIE evaluation pipeline on a completed question/answer pair.
 */
export async function evaluateCompletedAnswer(
  input: KcieEvaluationInput,
  options: EvaluateCompletedAnswerOptions = {},
): Promise<KcieEvaluationResult> {
  const env = options.env ?? process.env;
  const now = input.now ?? new Date();
  const evaluatedAt = now.toISOString();

  const question = typeof input.question === 'string' ? input.question.trim() : '';
  const answer = typeof input.answer === 'string' ? input.answer.trim() : '';
  if (!input.evaluationId || !question || !answer) {
    throw new Error('invalid_kcie_evaluation_input');
  }

  const tavilyKey = (
    env.TAVILY_SEARCH_API_KEY?.trim() ||
    env.TAVILY_API_KEY?.trim() ||
    ''
  ).trim();

  // 1 & 2. Classify question with existing KIR understanding.
  const intent = understandTurn({
    messages: [
      { role: 'user', content: question },
      { role: 'assistant', content: answer },
    ],
    modelId: 'kavora',
    extendedThinking: false,
    webSearch: false,
    hasAttachments: false,
    hasImages: false,
    hasPdf: false,
    hasConnectedAppTurn: false,
    latestUserText: question,
    env: (key) => env[key],
    allowServerProviders: env.KAVORA_SERVER_PROVIDERS?.trim().toLowerCase() !== 'off',
    searchConfigured: Boolean(tavilyKey),
  });

  // 4. Skip external fact-checking for greetings, purely subjective answers, creative writing, and non-factual turns.
  if (isNonFactualTurn(question, answer, intent)) {
    return {
      evaluationId: input.evaluationId,
      evaluationVersion: KCIE_EVALUATION_VERSION,
      verdict: 'not_applicable',
      riskClassification: intent.risk,
      groundingScore: 1,
      issueCodes: [],
      evidenceRefs: [],
      claimsChecked: 0,
      searchesPerformed: 0,
      candidates: [],
      evaluatedAt,
    };
  }

  // 3. Extract material factual claims from the completed answer (bounded to 12).
  const claims = extractMaterialClaims(answer, KCIE_MAX_CLAIMS);
  if (claims.length === 0) {
    return {
      evaluationId: input.evaluationId,
      evaluationVersion: KCIE_EVALUATION_VERSION,
      verdict: 'not_applicable',
      riskClassification: intent.risk,
      groundingScore: 1,
      issueCodes: [],
      evidenceRefs: [],
      claimsChecked: 0,
      searchesPerformed: 0,
      candidates: [],
      evaluatedAt,
    };
  }

  // 5. Bounded Tavily searches using sanitized material claims (never raw conversation).
  const configuredMaxSearches = options.maxSearchesPerAnswer ?? KCIE_MAX_SEARCH_QUERIES;
  const searchQueries = buildSearchQueriesFromClaims(claims, configuredMaxSearches);
  const searchFn = options.searchRunner ?? searchTavily;

  const rawCandidates: EvidenceCandidate[] = [];
  let searchesPerformed = 0;
  let searchFailed = false;

  if (tavilyKey && searchQueries.length > 0) {
    for (const query of searchQueries) {
      if (options.signal?.aborted) break;
      searchesPerformed += 1;
      const searchResult = await searchFn(query, {
        apiKey: tavilyKey,
        count: KCIE_MAX_RESULTS_PER_QUERY,
        timeoutMs: KCIE_SEARCH_TIMEOUT_MS,
        maxAttempts: 1,
        searchDepth: 'basic',
        signal: options.signal,
        fetchImpl: options.fetchImpl,
      });
      if (!searchResult.ok) {
        searchFailed = true;
        continue;
      }
      rawCandidates.push(...providerHitsToCandidates(searchResult.hits, evaluatedAt));
    }
  } else if (!tavilyKey && searchQueries.length > 0) {
    searchFailed = true;
  }

  // 6. Rank and deduplicate retrieved evidence using existing evidence-quality ranking.
  const sanitizedTopicQuery = sanitizeClaimForSearch(claims[0] ?? question, 220) || 'factual verification';
  const queryIntent = classifyQueryIntent(sanitizedTopicQuery, now);
  if (intent.needsFreshness && !queryIntent.needsFreshness) {
    queryIntent.needsFreshness = true;
  }
  const rankedEvidence = rankSearchEvidence(sanitizedTopicQuery, rawCandidates, {
    now,
    intent: queryIntent,
  }).slice(0, KCIE_MAX_EVIDENCE_SOURCES);

  const webSources: WebSource[] = rankedEvidence.map((entry) => ({
    title: entry.title,
    url: entry.url,
    domain: entry.domain || extractDomain(entry.url) || 'unknown',
    snippet: sanitizeUntrustedSnippet(entry.sanitizedSnippet, KCIE_MAX_SOURCE_TEXT_CHARS),
    ...(entry.publishedAt ? { publishedAt: entry.publishedAt } : {}),
  }));

  // 7 & 8. Build KIR evidence set and audit draft using existing KIR claim-auditing functions.
  const kirEvidence = buildEvidenceSet({
    intent,
    query: sanitizedTopicQuery,
    outcome: { sources: webSources, pages: [] },
    now,
  });
  const audited = auditDraft({ evidence: kirEvidence, draft: answer });

  // 9. Run existing reliability verifier where inputs are available.
  const reliabilityDecision = decideReliability({
    messages: [{ role: 'user', content: question }],
    webSearch: webSources.length > 0,
    latestUserText: question,
  });
  const reliabilitySnapshot = snapshotFromWebSearch({
    query: sanitizedTopicQuery,
    sources: webSources,
  });
  const verificationReport = verifyAnswer({
    answer,
    snapshot: reliabilitySnapshot,
    decision: reliabilityDecision,
  });

  // 10. Combine signals into separate, calibrated KCIE classifications.
  const rankedByUrl = new Map(rankedEvidence.map((r) => [r.url, r]));
  const claimAssessments = audited.claims.map((kirClaim) =>
    assessClaim(
      kirClaim.text,
      kirClaim.support,
      kirClaim.reason,
      audited.sources,
      rankedByUrl,
      intent.needsFreshness,
    ),
  );

  const issueSet = new Set<KcieIssueCode>();
  for (const issue of verificationReport.issues) {
    // Do not treat heuristic unsupported_claim alone as contradicted_claim.
    if (issue.code === 'contradicted_claim' && !claimAssessments.some((c) => c.verdict === 'contradicted')) {
      continue;
    }
    issueSet.add(mapVerificationIssueCode(issue.code));
  }

  if (searchFailed && webSources.length === 0) {
    issueSet.add('search_unavailable');
  }
  if (claimAssessments.some((c) => c.numericMismatch)) {
    issueSet.add('numeric_mismatch');
  }
  if (claimAssessments.some((c) => c.staleEvidence)) {
    issueSet.add('stale_evidence');
  }
  if (
    claimAssessments.some((c) => c.verdict === 'contradicted') ||
    audited.conflicts.length > 0 && claimAssessments.some((c) => c.verdict !== 'supported')
  ) {
    if (claimAssessments.some((c) => c.verdict === 'contradicted')) {
      issueSet.add('contradicted_claim');
    }
  }
  if (claimAssessments.some((c) => c.verdict === 'potentially_unsupported') && webSources.length > 0) {
    issueSet.add('unsupported_claim');
  }

  let verdict: KcieVerdict;
  if (webSources.length === 0) {
    verdict = 'insufficient_evidence';
  } else if (claimAssessments.some((c) => c.verdict === 'contradicted')) {
    verdict = 'contradicted';
  } else if (claimAssessments.every((c) => c.verdict === 'supported')) {
    verdict = 'supported';
  } else if (
    claimAssessments.every(
      (c) => c.verdict === 'supported' || c.verdict === 'weakly_supported',
    )
  ) {
    verdict = 'weakly_supported';
  } else {
    verdict = 'potentially_unsupported';
  }

  const deterministicGrounding =
    webSources.length === 0
      ? 0
      : clamp01(audited.groundingScore * 0.7 + verificationReport.groundingScore * 0.3);

  const evidenceRefs = toPublicEvidenceRefs(audited.sources);

  // Optional secondary LLM judge (never overrules strong contradictory evidence).
  const judgeSignal = await runOptionalSecondaryJudge({
    question,
    answer,
    claims,
    evidenceRefs,
    deterministicVerdict: verdict,
    env,
    fetchImpl: options.fetchImpl,
    signal: options.signal,
    streamImpl: options.streamImpl,
  });

  if (judgeSignal) {
    // Secondary signal only: never overrules strong contradictory evidence automatically.
    if (
      verdict !== 'contradicted' &&
      verdict !== 'insufficient_evidence' &&
      judgeSignal.verdict === 'potentially_unsupported' &&
      judgeSignal.confidence >= 0.75 &&
      verdict === 'weakly_supported'
    ) {
      issueSet.add('judge_flagged_ambiguity');
    }
  }

  const issueCodes = [...issueSet].slice(0, 16);
  const candidates = buildImprovementCandidates({
    intentCategory: intent.category,
    verdict,
    issueCodes,
    evidenceRefs,
    rankedEvidence,
  });

  return {
    evaluationId: input.evaluationId,
    evaluationVersion: KCIE_EVALUATION_VERSION,
    verdict,
    riskClassification: intent.risk,
    groundingScore: deterministicGrounding,
    issueCodes,
    evidenceRefs,
    claimsChecked: claims.length,
    searchesPerformed,
    candidates,
    ...(judgeSignal ? { judgeSignal } : {}),
    evaluatedAt,
  };
}
