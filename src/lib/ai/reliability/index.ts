export type {
  ReliabilityTier,
  ReliabilityDomain,
  ReliabilityDecision,
  EvidenceSnapshot,
  EvidenceSourceRef,
  VerificationReport,
  VerificationIssue,
  ClaimCheck,
  CorrectionResult,
  ReliabilityMetricsSnapshot,
} from './types';

export { decideReliability } from './router';
export { snapshotFromWebSearch, snapshotFromReAct, flattenEvidenceSources, knownEvidenceUrls } from './evidence';
export { verifyAnswer } from './verify';
export { deterministicCorrect } from './correct';
export { buildCorrectionPrompt, CORRECTION_SYSTEM_PROMPT } from './correction-prompt';
export {
  recordReliabilityDecision,
  recordVerificationReport,
  recordCorrectionAttempt,
  recordVerificationFailure,
  getReliabilityMetricsSnapshot,
  resetReliabilityMetrics,
} from './metrics';

import type { ReliabilityDecision } from './types';

/**
 * System-prompt instructions for evidence-grounded, uncertainty-aware answers.
 * Appended only when the router asks for prompt reinforcement.
 */
export function reliabilityPromptRules(decision: ReliabilityDecision): string {
  const lines = [
    'Reliability rules (apply silently):',
    '- Base factual claims on retrieved evidence or clearly reliable context available in this conversation.',
    '- Distinguish retrieved facts from your own reasoning or background knowledge.',
    '- Never invent sources, citations, URLs, quotes, numbers, dates, or verification results.',
    '- If evidence is missing, conflicting, outdated, or insufficient, say so plainly and briefly.',
    '- When sources conflict on a material point, state the disagreement and what remains uncertain.',
    '- Do not guess to fill evidence gaps; prefer a narrower, accurate answer over a complete-sounding guess.',
    '- Use cautious language for unverified or time-sensitive claims.',
  ];

  if (decision.domain === 'medical' || decision.domain === 'legal' || decision.domain === 'financial') {
    lines.push('- This topic can be high-stakes: give general, source-grounded information and avoid presenting it as professional advice.');
  }
  if (decision.domain === 'security') {
    lines.push('- For security-sensitive claims, prefer primary advisories/docs and do not guess exploitability or affected versions.');
  }
  if (decision.domain === 'current_events') {
    lines.push('- For current-information claims, anchor to retrieved evidence and make the timing uncertainty explicit when freshness cannot be confirmed.');
  }

  return lines.join('\n');
}
