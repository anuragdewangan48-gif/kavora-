import { knownEvidenceUrls, normalizeUrlForCompare, flattenEvidenceSources } from './evidence';
import type { EvidenceSnapshot, ReliabilityDecision, VerificationReport, CorrectionResult } from './types';

const FABRICATED_CITATION_RE = /\[(\d{1,2})\](?!\()/g;
const MARKDOWN_LINK_RE = /(?<!!)\[([^\]]{0,160})\]\((https?:\/\/[^)\s]+)\)/g;

function stripFabricatedCitationMarkers(text: string, maxSource: number): { text: string; changed: boolean } {
  let changed = false;
  const next = text.replace(FABRICATED_CITATION_RE, (match, digits: string) => {
    const n = Number(digits);
    // Remove out-of-range markers or any numeric citation marker in strict/web-evidence mode.
    if (n < 1 || n > maxSource || maxSource === 0) {
      changed = true;
      return '';
    }
    // Even in-range markers: for web-search grounded answers the style forbids them.
    changed = true;
    return '';
  });
  return { text: next.replace(/ {2,}/g, ' ').replace(/ \./g, '.').replace(/ ,/g, ','), changed };
}

function stripUngroundedLinks(text: string, snapshot: EvidenceSnapshot, decision: ReliabilityDecision): { text: string; changed: boolean } {
  const refs = flattenEvidenceSources(snapshot);
  const knownUrls = knownEvidenceUrls(snapshot);
  const evidenceBacked = snapshot.webSources.length > 0 || snapshot.pageReadSources.length > 0 || snapshot.otherSources.length > 0;
  const knownDomains = new Set(refs.map((r) => (r.domain ?? '').toLowerCase()).filter(Boolean));
  let changed = false;

  const next = text.replace(MARKDOWN_LINK_RE, (raw, label: string, url: string) => {
    const normalized = normalizeUrlForCompare(url);
    if (!normalized) {
      changed = true;
      return label || '';
    }
    if (evidenceBacked) {
      if (knownUrls.has(normalized)) return raw;
      const linkDomain = (() => {
        try {
          return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
        } catch {
          return '';
        }
      })();
      const domainKnown = linkDomain && knownDomains.has(linkDomain);
      if (decision.tier === 'strict' || !domainKnown) {
        changed = true;
        return label || '';
      }
      return raw;
    }
    if (decision.tier === 'strict' && decision.verifyBeforePresent) {
      changed = true;
      return label || '';
    }
    return raw;
  });

  return { text: next, changed };
}

function softenOverconfidence(text: string): { text: string; changed: boolean } {
  const replacements: Array<[RegExp, string]> = [
    [/\bdefinitely\b/gi, 'likely'],
    [/\bwithout (?:a )?doubt\b/gi, 'based on available information'],
    [/\babsolutely certain\b/gi, 'reasonably confident'],
    [/\bguaranteed\b/gi, 'expected'],
    [/\bthere is no doubt\b/gi, 'the available information suggests'],
    [/\bi can confirm\b/gi, 'available evidence indicates'],
    [/\bwe can confirm\b/gi, 'available evidence indicates'],
    [/\bit is confirmed that\b/gi, 'available evidence indicates that'],
    [/\bconfirmed that\b/gi, 'indicates that'],
  ];
  let next = text;
  let changed = false;
  for (const [re, replacement] of replacements) {
    const updated = next.replace(re, replacement);
    if (updated !== next) {
      next = updated;
      changed = true;
    }
  }
  return { text: next, changed };
}

function appendUncertaintyNote(text: string, decision: ReliabilityDecision, snapshot: EvidenceSnapshot): { text: string; changed: boolean } {
  const alreadyQualified =
    /\b(?:may be outdated|as of|i don't have live|i do not have live|cannot verify|can't verify|unverified|not able to verify|could not verify|i couldn't verify|based on available|limited evidence|no live evidence)\b/i.test(
      text,
    );
  if (alreadyQualified) return { text, changed: false };

  if (!snapshot.hasLiveEvidence && decision.domain === 'current_events') {
    return {
      text: text.trimEnd() + '\n\n*Note: I could not confirm this against live sources in this turn, so some details may have changed.*',
      changed: true,
    };
  }
  if (!snapshot.hasLiveEvidence && (decision.domain === 'medical' || decision.domain === 'legal' || decision.domain === 'financial' || decision.domain === 'security')) {
    return {
      text: text.trimEnd() + '\n\n*Note: This is general information, not a substitute for a qualified professional. Verify important details with an authoritative source.*',
      changed: true,
    };
  }
  if (snapshot.sourceCount === 0 && decision.tier === 'strict') {
    return {
      text: text.trimEnd() + '\n\n*Note: I could not verify these claims against retrieved evidence in this turn.*',
      changed: true,
    };
  }
  return { text, changed: false };
}

export function deterministicCorrect(input: {
  answer: string;
  report: VerificationReport;
  decision: ReliabilityDecision;
  snapshot: EvidenceSnapshot;
}): CorrectionResult {
  let text = input.answer;
  const applied: string[] = [];

  const hasCitationIssue = input.report.issues.some((i) => i.code === 'fabricated_citation_marker');
  if (hasCitationIssue) {
    const maxSource = Math.max(input.snapshot.webSources.length, input.snapshot.pageReadSources.length + input.snapshot.otherSources.length);
    const res = stripFabricatedCitationMarkers(text, maxSource);
    if (res.changed) {
      text = res.text;
      applied.push('removed_fabricated_citation_markers');
    }
  }

  const hasUrlIssue = input.report.issues.some((i) => i.code === 'fabricated_url');
  if (hasUrlIssue) {
    const res = stripUngroundedLinks(text, input.snapshot, input.decision);
    if (res.changed) {
      text = res.text;
      applied.push('removed_unverified_links');
    }
  }

  const hasOverconfidence = input.report.issues.some((i) => i.code === 'overconfident_without_evidence');
  if (hasOverconfidence) {
    const res = softenOverconfidence(text);
    if (res.changed) {
      text = res.text;
      applied.push('softened_overconfidence');
    }
  }

  const needsUncertaintyNote = input.report.issues.some((i) =>
    i.code === 'missing_evidence' || i.code === 'stale_risk_unqualified' || (i.code === 'unsupported_claim' && input.decision.tier === 'strict'),
  );
  if (needsUncertaintyNote) {
    const res = appendUncertaintyNote(text, input.decision, input.snapshot);
    if (res.changed) {
      text = res.text;
      applied.push('added_uncertainty_note');
    }
  }

  // If the answer claimed to read a page but no page text exists, remove the claim.
  const hasUnreadClaim = input.report.issues.some((i) => i.code === 'unread_page_claim');
  if (hasUnreadClaim) {
    const before = text;
    text = text.replace(/\b(?:I (?:opened|read|checked|visited|browsed|reviewed) (?:the|that|this) (?:page|site|website|link|article)(?:[^.!\n]*[.!\n]?))/gi, (m) => {
      // Keep the sentence structure minimal: replace with a safe statement.
      void m;
      return 'I could not read the page content in this turn. ';
    });
    text = text.replace(/\bAfter reading the (?:page|article|site)[^.\n]*[.!\n]?/gi, '');
    if (text !== before) applied.push('removed_unread_page_claim');
  }

  return { text, applied, usedLlm: false };
}
