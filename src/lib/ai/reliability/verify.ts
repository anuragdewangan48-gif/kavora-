import { normalizeUrlForCompare, flattenEvidenceSources, evidenceTextCorpus } from './evidence';
import type {
  ClaimCheck,
  EvidenceSnapshot,
  ReliabilityDecision,
  VerificationIssue,
  VerificationReport,
} from './types';

const FABRICATED_CITATION_RE = /\[(\d{1,2})\](?!\()/g;
// Negative lookbehind avoids matching image markdown ![alt](url) as a citation link.
const MARKDOWN_LINK_RE = /(?<!!)\[([^\]]{0,160})\]\((https?:\/\/[^)\s]+)\)/g;

const OVERCONFIDENCE_RE =
  /\b(?:definitely|certainly|guaranteed|without (?:a )?doubt|100%|absolutely certain|it is confirmed that|confirmed that|we can confirm|i can confirm|there is no doubt)\b/i;

const UNREAD_PAGE_CLAIM_RE =
  /\b(?:i (?:opened|read|checked|visited|browsed|reviewed) (?:the|that|this) (?:page|site|website|link|article)|after reading the (?:page|article|site)|the page (?:says|states|shows))\b/i;

const CURRENT_FACT_CLAIM_RE =
  /\b(?:as of (?:today|now|this year|20\d{2})|currently|right now|latest|today|this week|this month|this year)\b/i;

function excerpt(text: string, max = 140): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function extractMarkdownLinks(text: string): Array<{ label: string; url: string; raw: string }> {
  const links: Array<{ label: string; url: string; raw: string }> = [];
  for (const match of text.matchAll(MARKDOWN_LINK_RE)) {
    links.push({ label: match[1] ?? '', url: match[2] ?? '', raw: match[0] ?? '' });
  }
  return links;
}

function splitSentences(text: string): string[] {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]+`/g, ' ')
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s.length >= 20 && s.length <= 500);
}

function isFactualClaimSentence(sentence: string): boolean {
  if (/\?$/.test(sentence)) return false;
  // Numbers, dates, currency, percentages, versions, or strong factual verbs.
  if (/\b(?:\d[\d,]*(?:\.\d+)?%?|\$\s?\d|€\s?\d|£\s?\d|20\d{2}|19\d{2}|v\d+\.\d+)\b/.test(sentence)) return true;
  if (/\b(?:is|are|was|were|has|have|had|reported|announced|released|confirmed|according to|founded|launched|died|born|costs?|priced at)\b/i.test(sentence)) {
    // Avoid generic advice sentences.
    if (/\b(?:should|consider|might|could|may|can help|try to|recommend)\b/i.test(sentence)) return false;
    return sentence.length <= 280;
  }
  return false;
}

function meaningfulTokens(text: string): string[] {
  const stop = new Set(['the','a','an','and','or','but','to','of','in','on','at','for','from','with','by','as','is','are','was','were','be','been','being','it','its','this','that','these','those','their','there','they','them','than','then','into','also','about','over','under','after','before','not','no','yes','can','could','should','would','may','might','will','do','does','did','has','have','had','more','most','some','any','such','only','very','just','per','via']);
  return (text.toLowerCase().match(/[a-z0-9][a-z0-9.-]{1,}/g) ?? []).filter((t) => !stop.has(t) && t.length > 1);
}

function overlapScore(claim: string, corpus: string): number {
  const tokens = meaningfulTokens(claim);
  if (tokens.length === 0) return 0;
  let hits = 0;
  for (const token of tokens) {
    if (corpus.includes(token)) hits += 1;
  }
  return hits / tokens.length;
}

function numbersIn(text: string): string[] {
  const matches = text.match(/(?<![a-zA-Z])\d[\d,]*(?:\.\d+)?%?(?![a-zA-Z])/g) ?? [];
  return matches.map((m) => m.replace(/,/g, '')).filter((m) => m.length > 0);
}

function hasConflictingNumber(claim: string, corpus: string): boolean {
  const claimNumbers = numbersIn(claim);
  if (claimNumbers.length === 0) return false;
  // If the answer gives a very specific number that does not appear in evidence at all,
  // treat as unsupported (not necessarily contradicted). Only mark contradicted when we can
  // see the same subject context but a different number — which is too error-prone heuristically.
  // So we return false here and handle "unsupported specific number" elsewhere.
  void corpus;
  return false;
}

function sourceNameMentioned(answer: string, snapshot: EvidenceSnapshot): VerificationIssue[] {
  const issues: VerificationIssue[] = [];
  // Catch "According to <Name>" where name is not in known sources/domains.
  const refs = flattenEvidenceSources(snapshot);
  if (refs.length === 0) return issues;
  const knownNames = refs.flatMap((r) => [r.title, r.domain ?? '']).map((s) => s.toLowerCase()).filter(Boolean);
  const re = /\baccording to\s+([A-Z][A-Za-z0-9&.' -]{1,60}?)(?=[,\s])/g;
  for (const match of answer.matchAll(re)) {
    const name = (match[1] ?? '').trim().toLowerCase();
    if (!name || name.length < 3) continue;
    if (name === 'the' || name === 'a' || name === 'an' || name === 'some') continue;
    // Allow generic references.
    if (/^(?:reports?|sources?|officials?|experts?|researchers?|studies|data|documents?)$/.test(name)) continue;
    const known = knownNames.some((k) => k.includes(name) || name.includes(k) || k.split(/\s+/).some((part) => part.length > 3 && name.includes(part)));
    if (!known) {
      // Only flag when the name looks specific but absent.
      issues.push({
        code: 'source_name_mismatch',
        message: 'Answer attributes a claim to a source name that was not in the retrieved evidence.',
        excerpt: excerpt(match[0]),
      });
      break; // one signal is enough
    }
  }
  return issues;
}

export function verifyAnswer(input: {
  answer: string;
  snapshot: EvidenceSnapshot;
  decision: ReliabilityDecision;
}): VerificationReport {
  const { answer, snapshot, decision } = input;
  const issues: VerificationIssue[] = [];
  const claimChecks: ClaimCheck[] = [];
  const refs = flattenEvidenceSources(snapshot);
  const corpus = evidenceTextCorpus(snapshot);
  const knownUrls = new Set<string>();
  for (const ref of refs) {
    if (ref.url) {
      const n = normalizeUrlForCompare(ref.url);
      if (n) knownUrls.add(n);
    }
  }
  // Also allow the exact URLs as they appeared in web sources.
  for (const source of snapshot.webSources) {
    const n = normalizeUrlForCompare(source.url);
    if (n) knownUrls.add(n);
  }

  // 1) Fabricated numeric citation markers in web-search grounded answers.
  if (snapshot.webSources.length > 0 || decision.tier === 'strict') {
    const markers = [...answer.matchAll(FABRICATED_CITATION_RE)].map((m) => Number(m[1]));
    const outOfRange = markers.filter((n) => n < 1 || n > Math.max(snapshot.webSources.length, refs.length));
    const hasAny = markers.length > 0;
    if (hasAny) {
      issues.push({
        code: 'fabricated_citation_marker',
        message:
          outOfRange.length > 0
            ? 'Answer contains numeric citation markers that do not map to retrieved sources.'
            : 'Answer uses numeric citation markers where natural source attribution is required.',
        excerpt: excerpt(answer.match(FABRICATED_CITATION_RE)?.[0] ?? '[n]'),
      });
    }
  }

  // 2) Fabricated / ungrounded markdown links.
  const links = extractMarkdownLinks(answer);
  const evidenceBacked = snapshot.webSources.length > 0 || snapshot.pageReadSources.length > 0 || snapshot.otherSources.length > 0;
  for (const link of links) {
    const normalized = normalizeUrlForCompare(link.url);
    if (!normalized) {
      issues.push({
        code: 'fabricated_url',
        message: 'Answer contains a malformed URL.',
        excerpt: excerpt(link.raw),
      });
      continue;
    }
    // Only enforce evidence-URL matching when this turn actually had evidence.
    // For non-evidence turns, links may be general references and flagging them would be noisy.
    if (evidenceBacked && !knownUrls.has(normalized)) {
      // Allow links to known domains only when there is no exact URL match but the domain is in evidence
      // and the answer is not in strict mode. In strict mode, require exact evidence URL.
      const linkDomain = (() => {
        try {
          return new URL(link.url).hostname.toLowerCase().replace(/^www\./, '');
        } catch {
          return '';
        }
      })();
      const knownDomains = new Set(refs.map((r) => (r.domain ?? '').toLowerCase()).filter(Boolean));
      const domainKnown = linkDomain && knownDomains.has(linkDomain);
      if (decision.tier === 'strict' || !domainKnown) {
        issues.push({
          code: 'fabricated_url',
          message: 'Answer contains a link that is not present in retrieved evidence.',
          excerpt: excerpt(link.raw),
        });
      }
    } else if (!evidenceBacked && decision.tier === 'strict' && decision.verifyBeforePresent) {
      // Strict no-evidence factual turn: any external link is suspect.
      issues.push({
        code: 'fabricated_url',
        message: 'Answer contains an external link but no evidence was retrieved to verify it.',
        excerpt: excerpt(link.raw),
      });
    }
  }

  // 3) Unread page claims.
  if (!snapshot.hasPageText && UNREAD_PAGE_CLAIM_RE.test(answer)) {
    issues.push({
      code: 'unread_page_claim',
      message: 'Answer claims a page was read, but no page text was retrieved.',
      excerpt: excerpt(answer.match(UNREAD_PAGE_CLAIM_RE)?.[0] ?? ''),
    });
  }

  // 4) Overconfidence without evidence.
  if (decision.tier !== 'fast') {
    const noEvidence = snapshot.sourceCount === 0;
    const weakEvidence = !snapshot.hasLiveEvidence && snapshot.sourceCount > 0;
    if ((noEvidence || weakEvidence) && OVERCONFIDENCE_RE.test(answer) && (decision.domain !== 'none' || CURRENT_FACT_CLAIM_RE.test(answer) || snapshot.webSources.length === 0 && decision.verifyBeforePresent)) {
      issues.push({
        code: 'overconfident_without_evidence',
        message: 'Answer uses strong certainty language without adequate live evidence.',
        excerpt: excerpt(answer.match(OVERCONFIDENCE_RE)?.[0] ?? ''),
      });
    }
  }

  // 5) Source name mismatch.
  issues.push(...sourceNameMentioned(answer, snapshot));

  // 6) Claim checks (heuristic). Only meaningful when we have evidence to compare against.
  const sentences = splitSentences(answer);
  const factualClaims = sentences.filter(isFactualClaimSentence).slice(0, 12);
  let unsupportedCount = 0;
  let contradictedCount = 0;

  for (const claim of factualClaims) {
    const score = overlapScore(claim, corpus);
    const claimNums = numbersIn(claim);
    const missingNumbers = claimNums.filter((n) => n.length >= 2 && !corpus.includes(n));
    const hasSpecificNumberMissing = missingNumbers.length > 0 && claimNums.length > 0;

    let support: ClaimCheck['support'] = 'supported';
    let reason = 'Claim overlaps with retrieved evidence.';

    if (snapshot.sourceCount === 0) {
      if (decision.verifyBeforePresent || decision.domain !== 'none') {
        support = hasSpecificNumberMissing || CURRENT_FACT_CLAIM_RE.test(claim) ? 'unsupported' : 'weakly_supported';
        reason = hasSpecificNumberMissing
          ? 'Specific numeric/date claim has no supporting evidence.'
          : 'Factual claim is not backed by retrieved evidence.';
      } else {
        support = 'weakly_supported';
        reason = 'No retrieved evidence available for this claim.';
      }
    } else if (hasConflictingNumber(claim, corpus)) {
      support = 'contradicted';
      reason = 'Claim appears to conflict with retrieved evidence.';
    } else if (score < 0.18 && hasSpecificNumberMissing) {
      support = 'unsupported';
      reason = 'Specific claim details do not appear in retrieved evidence.';
    } else if (score < 0.22) {
      support = hasSpecificNumberMissing ? 'unsupported' : 'weakly_supported';
      reason = 'Claim has limited overlap with retrieved evidence.';
    } else if (score < 0.38 && hasSpecificNumberMissing) {
      support = 'weakly_supported';
      reason = 'Claim overlaps generally, but specific numbers/dates are not evidenced.';
    }

    if (support === 'unsupported') unsupportedCount += 1;
    if (support === 'contradicted') contradictedCount += 1;

    claimChecks.push({ claim: excerpt(claim, 220), support, reason, evidenceIndexes: [] });
  }

  // Escalate to issues when the answer makes multiple unsupported factual claims in strict mode.
  if (decision.tier === 'strict' && unsupportedCount > 0) {
    issues.push({
      code: 'unsupported_claim',
      message: `Detected ${unsupportedCount} factual claim(s) with weak or missing evidence support.`,
    });
  } else if (decision.tier === 'standard' && unsupportedCount >= 2) {
    issues.push({
      code: 'unsupported_claim',
      message: `Detected ${unsupportedCount} factual claim(s) with weak evidence support.`,
    });
  }
  if (contradictedCount > 0) {
    issues.push({
      code: 'contradicted_claim',
      message: `Detected ${contradictedCount} factual claim(s) that may conflict with evidence.`,
    });
  }

  // 7) Missing evidence for strict current/high-stakes turns.
  if (decision.tier === 'strict' && snapshot.sourceCount === 0 && (decision.domain !== 'none' || CURRENT_FACT_CLAIM_RE.test(answer))) {
    issues.push({
      code: 'missing_evidence',
      message: 'No live evidence was available for a high-risk factual answer.',
    });
  }

  // 8) Stale-risk: current-info question but answer presents as current with no evidence.
  if (decision.tier === 'strict' && !snapshot.hasLiveEvidence && CURRENT_FACT_CLAIM_RE.test(answer) && !/\b(?:may be outdated|as of|i don't have live|i do not have live|cannot verify|can't verify|unverified|not able to verify)\b/i.test(answer)) {
    issues.push({
      code: 'stale_risk_unqualified',
      message: 'Current-information answer is not qualified despite missing live evidence.',
    });
  }

  const totalClaims = claimChecks.length;
  const supportedClaims = claimChecks.filter((c) => c.support === 'supported').length;
  const weakClaims = claimChecks.filter((c) => c.support === 'weakly_supported').length;
  const groundingScore = totalClaims === 0
    ? (snapshot.hasLiveEvidence ? 0.85 : snapshot.sourceCount > 0 ? 0.65 : decision.tier === 'fast' ? 1 : 0.55)
    : Math.max(0, Math.min(1, (supportedClaims + weakClaims * 0.5) / totalClaims));

  // Correction policy.
  const hasMaterialIssue = issues.some((i) =>
    i.code === 'fabricated_url' ||
    i.code === 'fabricated_citation_marker' ||
    i.code === 'unread_page_claim' ||
    i.code === 'contradicted_claim' ||
    i.code === 'unsupported_claim' ||
    i.code === 'missing_evidence' ||
    i.code === 'stale_risk_unqualified',
  );
  const hasDeterministicOnlyIssue =
    issues.length > 0 &&
    issues.every((i) =>
      i.code === 'fabricated_url' ||
      i.code === 'fabricated_citation_marker' ||
      i.code === 'unread_page_claim' ||
      i.code === 'source_name_mismatch' ||
      i.code === 'overconfident_without_evidence',
    );

  const shouldCorrect = decision.tier === 'strict' ? hasMaterialIssue : hasDeterministicOnlyIssue;

  return {
    tier: decision.tier,
    checkedAt: new Date().toISOString(),
    claimChecks,
    issues,
    groundingScore,
    shouldCorrect,
    deterministicOnly: hasDeterministicOnlyIssue || !hasMaterialIssue,
  };
}
