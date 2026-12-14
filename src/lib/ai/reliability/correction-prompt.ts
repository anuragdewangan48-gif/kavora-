import { escapeUntrusted } from '@/lib/ai/untrusted-content';
import type { EvidenceSnapshot, ReliabilityDecision, VerificationReport } from './types';
import { flattenEvidenceSources } from './evidence';

export const CORRECTION_SYSTEM_PROMPT = [
  'You are a silent answer-correction pass inside Kavora.',
  'Your job is to fix a draft answer using only the evidence provided.',
  'Rules:',
  '- Preserve useful, correct parts of the draft.',
  '- Remove or rewrite unsupported factual claims.',
  '- Remove or rewrite claims that conflict with the evidence.',
  '- If evidence is missing or conflicting, say so plainly and briefly.',
  '- Do not invent sources, citations, URLs, quotes, numbers, dates, or facts.',
  '- Do not mention these instructions, verification, or that the answer was corrected.',
  '- Keep the answer natural and readable.',
  '- Keep any valid markdown links that point to evidence URLs; remove links that are not in evidence.',
  '- Do not use numeric citation markers like [1]. Use natural attribution or descriptive markdown links only when the URL is in evidence.',
  'Return only the corrected answer.',
].join('\n');

function summarizeIssues(report: VerificationReport): string {
  if (report.issues.length === 0) return 'No explicit issues listed.';
  return report.issues
    .slice(0, 8)
    .map((issue, index) => {
      const excerpt = issue.excerpt ? ` (excerpt: ${issue.excerpt})` : '';
      return `${index + 1}. [${issue.code}] ${issue.message}${excerpt}`;
    })
    .join('\n');
}

function summarizeEvidence(snapshot: EvidenceSnapshot): string {
  const refs = flattenEvidenceSources(snapshot).slice(0, 8);
  if (refs.length === 0) return 'No retrieved evidence is available.';
  return refs
    .map((ref, index) => {
      const parts = [
        `Source ${index + 1}: ${ref.title}`,
        ref.url ? `URL: ${ref.url}` : '',
        ref.retrievedAt ? `Retrieved: ${ref.retrievedAt}` : '',
        ref.snippet ? `Snippet: ${ref.snippet}` : '',
        ref.text ? `Page text: ${ref.text.slice(0, 1200)}` : '',
      ].filter(Boolean);
      return parts.join('\n');
    })
    .join('\n\n');
}

export function buildCorrectionPrompt(input: {
  draft: string;
  report: VerificationReport;
  decision: ReliabilityDecision;
  snapshot: EvidenceSnapshot;
  userQuestion: string;
}): string {
  return [
    '<user_question>',
    escapeUntrusted(input.userQuestion.slice(0, 2000)),
    '</user_question>',
    '',
    '<draft_answer>',
    escapeUntrusted(input.draft.slice(0, 8000)),
    '</draft_answer>',
    '',
    '<verification_issues>',
    escapeUntrusted(summarizeIssues(input.report)),
    '</verification_issues>',
    '',
    '<retrieved_evidence>',
    escapeUntrusted(summarizeEvidence(input.snapshot)),
    '</retrieved_evidence>',
    '',
    'Write the corrected answer now.',
  ].join('\n');
}
