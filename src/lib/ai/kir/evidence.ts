/**
 * ENGINE 4 — Evidence Intelligence.
 *
 * Builds one structured evidence set from whatever retrieval actually returned,
 * then audits the draft against it. This module *connects* to the existing
 * reliability engine rather than duplicating it:
 *
 *   - source authority, freshness and relevance come from
 *     `src/lib/research/evidence-quality.ts`, which already encodes the tiering
 *     and freshness rules used elsewhere in the product;
 *   - cross-source disagreement comes from that module's conflict detector;
 *   - final claim verification and correction stay in `@/lib/ai/reliability`.
 *
 * What this adds is the *link* between an evidence record and the claim it
 * supports, plus the honesty rules that stop a weak match from being called
 * verified. A source mentioning the same words is not support for a claim.
 */
import {
  classifyQueryIntent,
  detectSourceConflicts,
  extractDomain,
  rankSearchEvidence,
  sanitizeUntrustedSnippet,
  scoreFreshness,
  type RankedEvidence,
} from '@/lib/research/evidence-quality';
import type { WebSource } from '@/types/web-search';
import type { LiveIntelligenceResult } from '@/server/tools/live-intelligence';
import { canonicalUrlKey } from '@/server/search/url';
import type {
  KirClaim,
  KirEvidenceSet,
  KirEvidenceSource,
  KirExecutionOutcome,
  KirIntent,
} from './contracts';

/** Sources are capped so retrieval output cannot crowd out the conversation. */
export const KIR_MAX_EVIDENCE_SOURCES = 8;
/** Per-source text ceiling inside an evidence record. */
export const KIR_EVIDENCE_TEXT_CHARS = 1_600;
/** Claims audited per turn. */
export const KIR_MAX_CLAIMS_CHECKED = 12;

/**
 * Map the existing authority tiers onto the evidence record. A host the scorer
 * does not recognise keeps `unknown`; it is never promoted by guesswork.
 */
function authorityOf(ranked: RankedEvidence): KirEvidenceSource['authority'] {
  const tier = ranked.reliability?.tier;
  if (
    tier === 'primary-official' ||
    tier === 'academic-dataset' ||
    tier === 'standards-body' ||
    tier === 'reputable-technical' ||
    tier === 'encyclopedic' ||
    tier === 'community'
  ) {
    return tier;
  }
  return 'unknown';
}

/**
 * Assemble the evidence set.
 *
 * Sources are de-duplicated by canonical URL, ranked by the existing scorer,
 * and trimmed to a hard cap. A source whose URL is not absolute http(s) is
 * dropped: it can never be cited.
 */
export function buildEvidenceSet(input: {
  intent: KirIntent;
  query: string;
  outcome: Pick<KirExecutionOutcome, 'sources' | 'pages'>;
  liveIntelligence?: readonly LiveIntelligenceResult[];
  now?: Date;
}): KirEvidenceSet {
  const now = input.now ?? new Date();
  const intentClass = classifyQueryIntent(input.query, now);
  const candidates = new Map<string, { source: WebSource; text: string; pageTextRead: boolean }>();

  const add = (source: WebSource, text: string, pageTextRead: boolean) => {
    if (!/^https?:\/\//i.test(source.url)) return;
    const key = canonicalUrlKey(source.url);
    if (candidates.has(key)) {
      // A page body beats a snippet for the same URL.
      const existing = candidates.get(key)!;
      if (!existing.pageTextRead && pageTextRead) candidates.set(key, { source, text, pageTextRead });
      return;
    }
    if (candidates.size >= KIR_MAX_EVIDENCE_SOURCES * 2) return;
    candidates.set(key, { source, text, pageTextRead });
  };

  for (const page of input.outcome.pages) add(page.source, page.text, true);
  for (const source of input.outcome.sources) add(source, source.snippet, false);
  for (const result of input.liveIntelligence ?? []) {
    for (const source of result.sources) {
      add(
        {
          title: source.title,
          url: source.url,
          domain: extractDomain(source.url) || 'unknown',
          snippet: source.summary,
            },
        source.summary,
        false,
      );
    }
  }

  const ranked = rankSearchEvidence(
    input.query,
    [...candidates.values()].map((entry) => ({
      id: canonicalUrlKey(entry.source.url),
      title: entry.source.title,
      url: entry.source.url,
      snippet: entry.source.snippet,
      ...(entry.source.publishedAt ? { publishedAt: entry.source.publishedAt } : {}),
      ...(entry.pageTextRead ? { fullText: entry.text, evidenceGranularity: 'full-text' as const } : {}),
      retrievedAt: now.toISOString(),
    })),
    { intent: intentClass, now },
  );

  const byId = new Map([...candidates.entries()]);
  const sources: KirEvidenceSource[] = ranked.slice(0, KIR_MAX_EVIDENCE_SOURCES).map((entry, index) => {
    const raw = byId.get(entry.id);
    const text = raw ? raw.text : entry.sanitizedSnippet;
    return {
      id: `E${index + 1}`,
      url: entry.url,
      domain: entry.domain,
      title: entry.title,
      ...(entry.publishedAt ? { publishedAt: entry.publishedAt } : {}),
      retrievedAt: now.toISOString(),
      authority: authorityOf(entry),
      relevance: entry.relevanceScore,
      freshness: scoreFreshness(entry.publishedAt, intentClass, now).score,
      pageTextRead: raw?.pageTextRead ?? false,
      text: sanitizeUntrustedSnippet(text, KIR_EVIDENCE_TEXT_CHARS),
    };
  });

  // Two independent detectors, because they catch different disagreements:
  // the shared scorer catches polarity/number conflicts, and the structural
  // detector below catches "A asserts X, B says it failed to replicate X".
  const conflicts = detectSourceConflicts(
    ranked.slice(0, KIR_MAX_EVIDENCE_SOURCES).map((entry) => ({
      id: entry.canonicalUrl,
      title: entry.title,
      sanitizedSnippet: entry.sanitizedSnippet,
    })),
  ).map((conflict) => {
    const a = sources.findIndex((source) => canonicalUrlKey(source.url) === conflict.sourceAId);
    const b = sources.findIndex((source) => canonicalUrlKey(source.url) === conflict.sourceBId);
    // Both ids are canonical URLs; unmapped ones stay marked rather than dropped.
    return {
      topic: conflict.topic,
      sourceIds: [a === -1 ? '?' : sources[a]!.id, b === -1 ? '?' : sources[b]!.id],
      note: conflict.reason,
    };
  }).concat(structuralConflicts(sources));

  const live = input.outcome.pages.length > 0 || input.outcome.sources.length > 0;

  return {
    query: input.query,
    sources,
    claims: [],
    conflicts,
    live,
    empty: sources.length === 0,
    groundingScore: sources.length === 0 ? 0 : average(sources.map((source) => source.relevance)),
  };
}

/**
 * Structural disagreement between two sources discussing the same subject.
 *
 * The shared conflict detector needs shared positive/negative marker words. Real
 * research output often disagrees without using them: "reduced symptoms by 30
 * percent" and "did not reduce symptoms … failed to replicate" are a direct
 * contradiction, and a reader must be told. This detector requires a genuine
 * shared subject (two or more distinctive terms) and an explicit negation or
 * replication-failure on one side only.
 */
const NEGATION_PATTERN = /\b(?:did not|does not|didn't|doesn't|no effect|failed to|not (?:reduce|increase|improve|support|find|replicate)|contradict\w*|replicat\w* fail\w*|no evidence)\b/i;

export function structuralConflicts(
  sources: readonly KirEvidenceSource[],
): { topic: string; sourceIds: string[]; note: string }[] {
  const conflicts: { topic: string; sourceIds: string[]; note: string }[] = [];
  const negated = sources.map((source) => NEGATION_PATTERN.test(`${source.title}. ${source.text}`));
  for (let i = 0; i < sources.length; i += 1) {
    for (let j = i + 1; j < sources.length; j += 1) {
      if (negated[i] === negated[j]) continue;
      const a = new Set(terms(`${sources[i]!.title} ${sources[i]!.text}`));
      const shared = terms(`${sources[j]!.title} ${sources[j]!.text}`).filter(
        (term) => a.has(term) && term.length >= 4,
      );
      if (shared.length < 2) continue;
      conflicts.push({
        topic: shared.slice(0, 4).join(', '),
        sourceIds: [sources[i]!.id, sources[j]!.id],
        note: 'One source asserts a result that the other negates or reports as not replicated.',
      });
    }
  }
  return conflicts;
}

function average(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((total, value) => total + value, 0) / values.length;
}

// ---------------------------------------------------------------------------
// Claim auditing
// ---------------------------------------------------------------------------

const STOP_WORDS = new Set(
  'a an the and or but if then than that this these those is are was were be been being of in on at to for from with by as it its their there here we you they he she i not no do does did has have had can could would should may might will just also more most less least such very only into over under about between across per each any all some'.split(
    ' ',
  ),
);

function terms(text: string): string[] {
  const words = text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}.+#_-]*/gu) ?? [];
  return [...new Set(words.filter((word) => word.length > 2 && !STOP_WORDS.has(word)))];
}

/**
 * Split a draft into candidate factual claims.
 *
 * Only declarative sentences that assert something checkable are considered:
 * questions, headings, code fences, bullet fragments and hedged/directive
 * sentences are excluded, so the audit does not manufacture work.
 */
export function extractMaterialClaims(draft: string, limit = KIR_MAX_CLAIMS_CHECKED): string[] {
  const withoutCode = draft.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
  const sentences = withoutCode
    .split(/(?<=[.!?])\s+|\n{2,}/)
    .map((sentence) => sentence.replace(/\s+/g, ' ').trim())
    .filter((sentence) => {
      if (sentence.length < 40 || sentence.length > 400) return false;
      if (/^[#>|*-]\s/.test(sentence)) return false;
      if (sentence.endsWith('?')) return false;
      // Meta text about the answer rather than a fact in the world.
      if (/^(?:i |i'm |i'll |here|below|this answer|in short|note that|let me)/i.test(sentence)) return false;
      return true;
    })
    .slice(0, limit);
  return sentences;
}

/**
 * Judge one claim against the evidence set.
 *
 * Strict by construction:
 *  - no evidence at all                → unsupported (not "weakly supported");
 *  - fewer than two overlapping terms  → unsupported;
 *  - overlap but no distinctive term   → weakly_supported, never supported;
 *  - a numeric detail that no source carries → weakly_supported at best.
 *
 * "Supported" therefore means: this source demonstrably talks about the same
 * specific thing. It never means "a search result contained the same words".
 */
export function judgeClaim(claim: string, sources: readonly KirEvidenceSource[]): KirClaim {
  if (sources.length === 0) {
    return {
      text: claim,
      support: 'unsupported',
      evidenceIds: [],
      reason: 'no_evidence_retrieved',
    };
  }

  const claimTerms = terms(claim);
  const numbers = claim.match(/\d+(?:[.,]\d+)*%?/g) ?? [];
  const scored = sources.map((source) => {
    const sourceTerms = new Set(terms(`${source.title} ${source.text}`));
    const overlap = claimTerms.filter((term) => sourceTerms.has(term));
    const distinctive = overlap.filter((term) => term.length >= 6);
    // A number the source does not contain is disqualifying, not merely a weaker
    // match: "6.50 percent" and "9.75 percent" overlap on every other word.
    const numberMatch =
      numbers.length === 0 || numbers.every((value) => source.text.includes(value));
    return { source, overlap, distinctive, numberMatch };
  });

  // Prefer a source that carries the same numbers; a numeric mismatch cannot
  // support the claim no matter how much other wording it shares.
  const ranked = [...scored].sort((a, b) => {
    if (a.numberMatch !== b.numberMatch) return a.numberMatch ? -1 : 1;
    if (b.distinctive.length !== a.distinctive.length) return b.distinctive.length - a.distinctive.length;
    return b.overlap.length - a.overlap.length;
  });
  const best = ranked[0];
  if (numbers.length > 0 && scored.every((entry) => !entry.numberMatch)) {
    return {
      text: claim,
      support: 'unsupported',
      evidenceIds: [],
      reason: 'numeric_detail_absent_from_all_sources',
    };
  }
  if (!best || best.overlap.length < 2) {
    return { text: claim, support: 'unsupported', evidenceIds: [], reason: 'no_matching_source' };
  }
  const evidenceIds = scored
    .filter((entry) => entry.overlap.length >= 2)
    .map((entry) => entry.source.id);

  if (best.overlap.length < 3 || best.distinctive.length === 0) {
    return {
      text: claim,
      support: 'weakly_supported',
      evidenceIds,
      reason: 'generic_term_overlap',
    };
  }
  if (!best.numberMatch) {
    return {
      text: claim,
      support: 'weakly_supported',
      evidenceIds,
      reason: 'numeric_detail_not_in_source',
    };
  }
  return { text: claim, support: 'supported', evidenceIds, reason: 'distinctive_overlap' };
}

/**
 * Audit a finished draft and return the evidence set with claims attached.
 * `groundingScore` is the share of material claims that are at least weakly
 * supported; a turn with no claims scores by source availability instead.
 */
export function auditDraft(input: {
  evidence: KirEvidenceSet;
  draft: string;
}): KirEvidenceSet {
  const claims = extractMaterialClaims(input.draft).map((claim) =>
    judgeClaim(claim, input.evidence.sources),
  );
  const groundingScore =
    claims.length > 0
      ? claims.reduce(
          (total, claim) =>
            total +
            (claim.support === 'supported' ? 1 : claim.support === 'weakly_supported' ? 0.5 : 0),
          0,
        ) / claims.length
      : input.evidence.sources.length > 0
        ? average(input.evidence.sources.map((source) => source.relevance))
        : 0;
  return { ...input.evidence, claims, groundingScore };
}

/** Claims that must not be presented as established fact. */
export function unsupportedClaims(evidence: KirEvidenceSet): KirClaim[] {
  return evidence.claims.filter((claim) => claim.support === 'unsupported');
}

export function contradictedClaims(evidence: KirEvidenceSet): KirClaim[] {
  return evidence.claims.filter((claim) => claim.support === 'contradicted');
}

/**
 * One short, user-safe sentence stating the evidence limitation.
 *
 * Returns null when the answer is already grounded: saying nothing is correct
 * when nothing is missing, and a fixed sentence keeps the wording auditable.
 */
export function evidenceCaveat(input: {
  intent: KirIntent;
  evidence: KirEvidenceSet;
  cancelled?: boolean;
}): string | null {
  const { intent, evidence } = input;
  // A turn that never needed external evidence has nothing to disclose. This is
  // the guard that stops a correct computation or a definition being labelled
  // "unverified" simply because no web page was fetched.
  if (intent.evidenceNeed === 'none') return null;
  if (evidence.empty) {
    return 'I could not retrieve live sources for this, so the answer below relies on background knowledge and may not reflect the latest information.';
  }
  if (evidence.claims.some((claim) => claim.support === 'unsupported')) {
    return 'Some details below could not be confirmed against the retrieved sources, so treat those specifics with caution.';
  }
  if (evidence.conflicts.length > 0) {
    return 'The retrieved sources disagree on a point below; the disagreement is noted where it appears.';
  }
  return null;
}
