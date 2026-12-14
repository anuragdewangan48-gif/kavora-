/**
 * ENGINE 5 — Answer Intelligence and Composition.
 *
 * This module does not introduce a competing formatting system. Kavora already
 * owns answer shaping in three places:
 *
 *   - `src/config/persona.ts` — persona, response-formatting rules and the
 *     long-form/accuracy contracts;
 *   - `src/lib/ai/answer-enhancer.ts` — visual and streaming envelope handling;
 *   - `src/lib/ai/reliability` — verification, deterministic correction and the
 *     prompt reinforcement rules.
 *
 * What KIR adds is the *decision* about which of those apply, plus the small
 * number of turn-specific instructions that the existing pieces cannot infer:
 * the shape a comparison should take, an explicit "ask this one question"
 * instruction for an ambiguous turn, and one honest sentence when the evidence
 * is not there. Everything is additive text inside the existing prompt flow.
 *
 * Guardrails:
 *  - Never restate persona or formatting rules that already exist.
 *  - Never ask for headings on a simple reply.
 *  - Never expose internal reasoning, tool names, capability ids or metrics.
 */
import type { KirEvidenceSet, KirIntent, KirPlan, KirRouteDecision } from './contracts';
import { evidenceCaveat } from './evidence';

import { KIR_PROGRESS_TEXT, type KirProgressStage } from './contracts';

/** One-line status the UI can show while KIR works. Fixed strings only. */
export function progressText(stage: KirProgressStage): string {
  return KIR_PROGRESS_TEXT[stage];
}

/**
 * The stages a plan actually passes through, in order, for streaming status.
 * A direct turn produces none: there is no work to narrate.
 */
export function progressStagesFor(route: KirRouteDecision, plan: KirPlan): KirProgressStage[] {
  if (plan.steps.every((step) => !step.tool)) return [];
  const stages: KirProgressStage[] = [];
  const tools = new Set(plan.steps.map((step) => step.tool).filter(Boolean));
  if (tools.has('web_search')) stages.push('searching');
  if (tools.has('page_read')) stages.push('reading');
  if (tools.has('web_search') || tools.has('page_read')) stages.push('comparing');
  if (route.strategy === 'multi_step' || tools.size > 1) stages.push('verifying');
  stages.push('composing');
  return stages;
}

/**
 * The output-shape instruction. Deliberately terse: the persona already
 * specifies how to write, so this only says which structure this turn wants.
 */
function shapeInstruction(intent: KirIntent): string {
  switch (intent.output) {
    case 'comparison':
      return 'This turn compares options: use the same criteria for every option and a compact table only if it genuinely reads better than prose.';
    case 'steps':
      return 'This turn is procedural: give ordered steps, each one actionable, with prerequisites before the first step.';
    case 'sections':
      return 'This turn develops a substantial subject: use a few meaningful headings, and keep every section answering part of the question.';
    case 'code':
      return 'This turn involves code: fence every snippet with its language and keep explanations outside the fence.';
    case 'list':
      return 'This turn asks for a set of items: use a short list rather than paragraphs.';
    case 'short_explanation':
      // The persona already says to keep everyday replies brief; restating it
      // would be prompt weight with no effect.
      return '';
    case 'conversation':
      return '';
    default:
      return '';
  }
}

/**
 * The clarification instruction. Only produced when the runtime decided the
 * request cannot be answered honestly without one missing detail.
 */
function clarificationInstruction(intent: KirIntent): string {
  if (intent.ambiguity !== 'needs_clarification') return '';
  return [
    'This request is missing information that materially changes the answer.',
    'Ask exactly one short, specific question that would let you answer it.',
    'Do not guess the missing detail, do not pick an arbitrary interpretation, and do not answer a different question instead.',
    intent.ambiguityNote ? `What is missing: ${intent.ambiguityNote}` : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/**
 * Evidence instructions for a grounded turn. The existing web-search and
 * page-read rule blocks already cover untrusted-content handling and citation
 * style, so this only adds what the KIR evidence audit found.
 */
function evidenceInstruction(input: {
  intent: KirIntent;
  evidence: KirEvidenceSet;
}): string {
  const lines: string[] = [];
  const { intent, evidence } = input;
  if (intent.evidenceNeed === 'none') return '';

  if (evidence.empty) {
    lines.push(
      'No live source was retrieved for this turn. Answer from stable knowledge, say once and briefly that current details could not be confirmed, and do not imply that a search was performed.',
    );
    return lines.join('\n');
  }

  if (evidence.conflicts.length > 0) {
    lines.push(
      'The retrieved sources disagree on at least one material point. State the disagreement plainly and explain what it means for the answer rather than picking a side silently.',
    );
  }
  const unsupported = evidence.claims.filter((claim) => claim.support === 'unsupported').length;
  if (unsupported > 0) {
    lines.push(
      'Some specifics in the draft could not be matched to a retrieved source. Keep only what the sources actually support and drop or explicitly qualify the rest.',
    );
  }
  if (evidence.sources.some((source) => source.authority === 'primary-official')) {
    lines.push('Prefer the primary or official source when sources conflict on the same fact.');
  }
  return lines.join('\n');
}

/**
 * Full composition brief appended to the existing system prompt for this turn.
 *
 * Returns '' for an ordinary turn whose existing prompt is already correct, so
 * KIR adds no prompt weight where it has nothing to say.
 */
export function composeBrief(input: {
  intent: KirIntent;
  route: KirRouteDecision;
  plan: KirPlan;
  evidence?: KirEvidenceSet;
}): string {
  // The user-facing caveat is deliberately NOT part of this prompt: it belongs
  // in front of the reader as a fixed sentence the engine streams, not as an
  // instruction the model could paraphrase or bury.
  return [
    clarificationInstruction(input.intent),
    shapeInstruction(input.intent),
    input.evidence ? evidenceInstruction({ intent: input.intent, evidence: input.evidence }) : '',
  ]
    .map((part) => part.trim())
    .filter(Boolean)
    .join('\n\n');
}

/**
 * The one honest sentence to place before an answer whose evidence is missing,
 * conflicting or unsupported. Null when there is nothing to disclose.
 */
export function disclosureSentence(input: {
  intent: KirIntent;
  evidence?: KirEvidenceSet;
  cancelled?: boolean;
}): string | null {
  if (!input.evidence) return null;
  return evidenceCaveat({
    intent: input.intent,
    evidence: input.evidence,
    ...(input.cancelled ? { cancelled: true } : {}),
  });
}
