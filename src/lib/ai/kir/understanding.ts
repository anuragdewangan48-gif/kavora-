/**
 * ENGINE 1 — Cognitive Understanding.
 *
 * Classifies a turn's *task shape* deterministically. No LLM call: an extra
 * classifier round-trip before every message is the one cost KIR must never
 * add to simple chat. The existing `speed-router` already computes most of the
 * structural signals (complexity, code/math/lookup intent, greeting, follow-up),
 * so this module reuses them rather than re-deriving a second, conflicting
 * opinion in the same request.
 *
 * Deterministic also means testable: every branch here is a fixture in
 * `tests/kir-understanding.test.ts`.
 */
import { classifySpeed, type SpeedClassification } from '@/lib/ai/speed-router';
import type {
  KirAmbiguity,
  KirComplexity,
  KirEvidenceNeed,
  KirIntent,
  KirClarificationReason,
  KirOutputShape,
  KirTaskCategory,
  KirTurnInput,
} from './contracts';

// ---------------------------------------------------------------------------
// Lexical signals
// ---------------------------------------------------------------------------

/** A versioned, time-anchored request: the answer changes with the calendar. */
const CURRENT_INFO_PATTERN =
  /\b(?:latest|newest|recent|current(?:ly)?|today|tonight|yesterday|tomorrow|this (?:week|month|quarter|year)|right now|as of|up[- ]?to[- ]?date|breaking|just (?:announced|released|launched)|still (?:alive|supported|current)|news)\b/i;

/** Volatile numbers a model should not recall from memory. */
const VOLATILE_FACT_PATTERN =
  /\b(?:repo rate|interest rate|exchange rate|stock price|share price|market cap|valuation|election result|score(?:line)?|population|gdp|inflation|unemployment|weather|who won|who is the (?:current |present )?(?:ceo|president|prime minister|chairman|head|coach|manager)|release date|latest version|current version)\b/i;

const RESEARCH_PATTERN =
  /\b(?:research|investigate|survey|literature review|state of the art|compare (?:the )?(?:evidence|research|studies)|cite|sources?|deep dive|report on|analysis of the (?:field|market|landscape)|find (?:out )?(?:what|how|whether))\b/i;

const MULTI_STEP_PATTERN =
  /\b(?:then|after that|next,|finally|step \d|first[,\s].*\bsecond\b|and then|follow(?:ed)? by|for each|each of|across (?:all|every))\b/i;

const COMPARISON_PATTERN =
  /\b(?:vs\.?|versus|compared? (?:to|with)|difference between|which (?:is|one is) (?:better|faster|cheaper|safer|worse)|trade[- ]?offs?|pros and cons)\b/i;

const STEPS_PATTERN =
  /\b(?:how (?:do|can|should) i|how to|steps? (?:to|for)|walk me through|tutorial|guide (?:me|to)|set ?up|install|configure|deploy|migrat(?:e|ion)|teach me)\b/i;

const LIST_PATTERN =
  /\b(?:list|enumerate|name (?:the|some|five|three|ten)|give me (?:\d+|a few) (?:examples|ideas|options|ways)|examples of|bullet points)\b/i;

const CODE_PATTERN =
  /\b(?:code|function|class|component|hook|script|bug|error|exception|stack trace|typescript|javascript|python|sql|regex|api endpoint|refactor|unit test|compile)\b/i;

const MATH_PATTERN =
  /\b(?:calculate|compute|how much is|what is|solve|evaluate|sum of|average|percentage|percent of|derivative|integral|probability)\b/i;

/** Structured-data artifacts the user expects to be read, not guessed. */
const STRUCTURED_DATA_PATTERN =
  /\b(?:csv|json|tsv|spreadsheet|table of data|dataset|schema|dataframe|yaml|xml|log file|logs)\b/i;

const VERIFY_PATTERN =
  /\b(?:is it true|is that (?:true|correct|accurate)|verify|fact[- ]?check|double[- ]?check|confirm (?:that|whether)|did (?:this|that) (?:really|actually) happen|true or false)\b/i;

const RISK_PATTERNS: ReadonlyArray<readonly [KirIntent['risk'], RegExp]> = [
  [
    'high',
    /\b(?:diagnos\w*|dosage|overdose|suicid\w*|self[- ]harm|legal advice|lawsuit|sue|prosecut\w*|prison|evict\w*|bankrupt\w*|invest(?:ing|ment)? advice|which (?:stock|crypto|coin) (?:to buy|should i buy)|exploit\w*|malware|ransomware|bypass (?:auth|login|paywall)|hack (?:into|a ))\b/i,
  ],
  [
    'elevated',
    /\b(?:symptom\w*|medication\w*|pregnan\w*|tax(?:es)?\b|mortgage|insurance|visa|immigration|vulnerabilit\w*|cve-\d{4}-\d+|patient|dose|therapy|treatment)\b/i,
  ],
];

/**
 * Underspecified comparative questions: an opinion is asked about two or more
 * candidates with no criterion, context or use case. "Is Java better?" cannot
 * be answered honestly without knowing better at what, for whom. Answering
 * anyway invents the criterion, so the runtime asks exactly one question.
 */
const BARE_COMPARATIVE_PATTERN =
  /^\s*(?:is|are|was|were|which is|which one is)?\s*([\p{L}\p{N}+#.\- ]{1,40}?)\s+(?:better|worse|best|superior|faster|safer|cheaper)\s*\??\s*$/iu;

/** A criterion or subject already present means the question is answerable. */
const COMPARATIVE_CRITERION_PATTERN =
  /\b(?:for|when|at|than|because|since|in terms of|regarding|to (?:build|make|run|deploy|learn|use)|compared|vs\.?|versus|or)\b/i;

const GREETING_LIKE_PATTERN =
  /^(?:hi+|hello+|hey+|yo+|sup|hola|namaste|good (?:morning|afternoon|evening)|thanks?|thank you|ok(?:ay)?|cool|nice|great|got it|yes|no|sure)\b/i;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function riskOf(text: string): KirIntent['risk'] {
  for (const [level, pattern] of RISK_PATTERNS) if (pattern.test(text)) return level;
  return 'low';
}

function complexityFrom(speed: SpeedClassification, extraHeavy: boolean): KirComplexity {
  if (speed.instantKind) return 'trivial';
  if (extraHeavy) return 'complex';
  return speed.complexity;
}

function outputShapeFor(
  category: KirTaskCategory,
  text: string,
  wordCount: number,
): KirOutputShape {
  if (category === 'conversation') return 'conversation';
  if (category === 'coding') return 'code';
  if (COMPARISON_PATTERN.test(text)) return 'comparison';
  if (STEPS_PATTERN.test(text)) return 'steps';
  if (LIST_PATTERN.test(text)) return 'list';
  if (category === 'research' || wordCount > 120) return 'sections';
  if (wordCount <= 8) return 'short_explanation';
  return 'paragraphs';
}

/** A request to *produce* code, as opposed to one that merely names a language. */
function codeRequest(text: string): boolean {
  if (!CODE_PATTERN.test(text)) return false;
  return /\b(?:write|implement|create|build|fix|debug|refactor|optimi[sz]e|review|explain|why (?:does|is|do)|error|exception|compile|rewrite|convert|add)\b/i.test(
    text,
  );
}

/**
 * A bare comparative question ("Is Java better?") has no criterion and no
 * subject matter, so it is not a coding question even when the subject is a
 * programming language. Classified before code detection for exactly that
 * reason.
 */
function isBareComparative(text: string, speed: SpeedClassification): boolean {
  if (speed.isFollowUp) return false;
  const bare = BARE_COMPARATIVE_PATTERN.test(text.trim());
  if (!bare) return false;
  return (
    !COMPARATIVE_CRITERION_PATTERN.test(text.replace(BARE_COMPARATIVE_PATTERN, '')) &&
    !/\b(?:than|vs\.?|versus|or)\b/i.test(text)
  );
}

/** Categories in priority order; the first match with a real signal wins. */
function rankCategories(
  text: string,
  speed: SpeedClassification,
  input: KirTurnInput,
): KirTaskCategory[] {
  const ranked: KirTaskCategory[] = [];
  const push = (category: KirTaskCategory) => {
    if (!ranked.includes(category)) ranked.push(category);
  };

  if (input.hasImages) push('image_analysis');
  if (input.hasAttachments && !input.hasImages) push('document_analysis');
  if (VERIFY_PATTERN.test(text)) push('factual_verification');
  if (speed.signals.includes('math') || (MATH_PATTERN.test(text) && /\d/.test(text))) {
    push('mathematics');
  }
  // A bare comparative is a request for a judgement, not for source code.
  if (!isBareComparative(text, speed)) {
    if (speed.hasCodeBlock || speed.signals.includes('code') || codeRequest(text)) push('coding');
  }
  if (RESEARCH_PATTERN.test(text) || speed.signals.includes('analytical')) push('research');
  if (CURRENT_INFO_PATTERN.test(text) || VOLATILE_FACT_PATTERN.test(text)) {
    push('current_information');
  }
  if (STRUCTURED_DATA_PATTERN.test(text)) push('structured_data');
  if (MULTI_STEP_PATTERN.test(text)) push('multi_step');
  if (GREETING_LIKE_PATTERN.test(text) && speed.wordCount <= 12) push('conversation');
  // Stable factual questions about the world are knowledge, not reasoning; only
  // an explicit explanatory/analytical/deliberative signal is reasoning.
  if (
    speed.signals.includes('analytical') ||
    /\b(?:why\b|implications?|trade-?offs?|should i\b|which (?:approach|option)|evaluate|critique|design (?:a|an|the)\b|analy[sz]e)\b/i.test(
      text,
    ) ||
    MULTI_STEP_PATTERN.test(text)
  ) {
    push('reasoning');
  }
  push('general_knowledge');

  // Conversation wins over the generic fallback (a greeting is not a knowledge
  // question), but loses to a substantive category: "ok, now explain the CAP
  // theorem" opens conversationally and is still not chat.
  const conversationIndex = ranked.indexOf('conversation');
  if (conversationIndex > 0 && conversationIndex === ranked.length - 2) {
    ranked.splice(conversationIndex, 1);
    ranked.unshift('conversation');
  }
  return ranked;
}

function detectAmbiguity(
  text: string,
  category: KirTaskCategory,
  speed: SpeedClassification,
  hasAttachments: boolean,
  hasHistory: boolean,
): { ambiguity: KirAmbiguity; note?: string; reason?: KirClarificationReason } {
  if (speed.instantKind || category === 'conversation') return { ambiguity: 'none' };

  // A pronoun-only turn with no conversation to lean on has nothing to resolve.
  //
  // A supplied file *is* the referent: "What is on this whiteboard?" carries its
  // whiteboard with it. Asking which one would be asking the user to re-send
  // the thing already attached, so an attachment-bearing turn is never
  // clarified on deixis alone.
  if (
    !hasAttachments &&
    speed.wordCount <= 6 &&
    !speed.isFollowUp &&
    /^(?:what|how|why|which|who|when)\b/i.test(text) &&
    /\b(?:it|this|that|them|those|these)\b/i.test(text) &&
    !/\b(?:in|for|with|about)\b/i.test(text)
  ) {
    return {
      ambiguity: 'needs_clarification',
      note: 'The request refers to something not present in this conversation.',
      reason: 'deixis',
    };
  }

  const bare = BARE_COMPARATIVE_PATTERN.exec(text);
  if (bare) {
    const subject = bare[1]!.trim();
    const remainder = text.replace(bare[0], '');
    const hasCriterion =
      COMPARATIVE_CRITERION_PATTERN.test(remainder) ||
      /\bfor\b.*\b(?:use|project|team|job|app)\b/i.test(text);
    // "Is Java better than Python?" names both sides; that is answerable.
    const namesBothSides = /\b(?:than|vs\.?|versus|or)\b/i.test(text);
    if (subject.length >= 2 && !hasCriterion && !namesBothSides && !speed.isFollowUp) {
      return {
        ambiguity: 'needs_clarification',
        note: 'The comparison has no criterion, so "better" cannot be evaluated yet.',
        reason: 'comparison',
      };
    }
  }

  // "help me" / "fix it" in a thread that already has an answer is a request
  // to continue that thread, not a blank prompt: the model has the prior turn to
  // work from. Only a first turn with no target is genuinely unanswerable, and a
  // fixed question would otherwise drop the context the user just built.
  if (
    !hasHistory &&
    speed.wordCount <= 3 &&
    /\b(?:fix|solve|help|improve|review|check)\b/i.test(text)
  ) {
    return {
      ambiguity: 'needs_clarification',
      note: 'The request names an action but no target.',
      reason: 'action',
    };
  }

  // An open, high-scope request is answerable but the runtime should say what
  // it assumed rather than silently narrowing it.
  if (
    speed.wordCount <= 12 &&
    /^(?:tell me about|thoughts on|what about|anything on)\b/i.test(text) &&
    !/[,:]/.test(text)
  ) {
    return {
      ambiguity: 'underspecified',
      note: 'The topic is broad; the answer will pick a scope.',
    };
  }

  return { ambiguity: 'none' };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Classify one turn. Pure and synchronous: safe in the browser bundle, in the
 * route, in the engine, and inside a benchmark fixture.
 */
export function understandTurn(input: KirTurnInput): KirIntent {
  const speed = classifySpeed(input.messages as never);
  const text = (input.latestUserText ?? '').trim();
  const categories = rankCategories(text, speed, input);
  const category = categories[0] ?? 'general_knowledge';
  const signals = [...new Set(speed.signals)];

  if (input.hasImages) signals.push('attachment:image');
  else if (input.hasAttachments) signals.push('attachment:document');
  if (CURRENT_INFO_PATTERN.test(text)) signals.push('time-sensitive');
  if (VOLATILE_FACT_PATTERN.test(text)) signals.push('volatile-fact');

  // Freshness: the answer changes with the calendar, or the user asked for
  // something that is explicitly about the present.
  const needsFreshness =
    CURRENT_INFO_PATTERN.test(text) ||
    VOLATILE_FACT_PATTERN.test(text) ||
    speed.needsCurrentFacts ||
    speed.needsLiveFacts;

  // Evidence need. Required means: an answer without retrieval would be a
  // guess. Optional means: retrieval would help but its absence is honest.
  let evidenceNeed: KirEvidenceNeed = 'none';
  if (category === 'conversation') evidenceNeed = 'none';
  else if (category === 'current_information') evidenceNeed = 'required';
  else if (category === 'factual_verification') evidenceNeed = 'required';
  else if (category === 'research') evidenceNeed = 'required';
  else if (needsFreshness) evidenceNeed = 'required';
  else if (category === 'general_knowledge' || category === 'reasoning') {
    evidenceNeed = speed.needsLiveFacts ? 'required' : 'optional';
  } else if (category === 'multi_step') evidenceNeed = 'optional';

  // A turn answered purely from the request or the user's own artifacts needs
  // no outside evidence, no matter how live the topic sounds.
  if (
    category === 'mathematics' ||
    category === 'coding' ||
    category === 'document_analysis' ||
    category === 'image_analysis' ||
    category === 'conversation'
  ) {
    evidenceNeed =
      needsFreshness && category !== 'coding' && category !== 'conversation' ? 'optional' : 'none';
  }

  const hasHistory = input.messages.some(
    (message) => message.role === 'assistant' && message.content.trim().length > 0,
  );
  const {
    ambiguity,
    note,
    reason: ambiguityReason,
  } = detectAmbiguity(text, category, speed, input.hasAttachments, hasHistory);
  const wordCount = speed.wordCount;
  const output = outputShapeFor(category, text, wordCount);

  const heavyAnalysis =
    output === 'sections' ||
    categories.includes('research') ||
    (categories.includes('mathematics') && speed.signals.includes('proof'));

  const requiresAttachments =
    input.hasAttachments && (category === 'document_analysis' || category === 'image_analysis');

  const needsTools =
    category === 'mathematics' || category === 'coding' || evidenceNeed === 'required';

  return {
    text,
    category,
    categories,
    complexity: complexityFrom(speed, heavyAnalysis && wordCount > 40),
    output,
    ambiguity,
    ...(note ? { ambiguityNote: note } : {}),
    ...(ambiguityReason ? { ambiguityReason } : {}),
    evidenceNeed,
    needsFreshness,
    risk: riskOf(text),
    signals,
    requiresAttachments,
    needsVision: input.hasImages,
    needsTools,
  };
}

/**
 * Whether the runtime should promote an ordinary chat turn into a grounded
 * retrieval turn without the user pressing Web Search.
 *
 * Promotion is deliberately conservative: it needs a hard freshness signal, a
 * configured search provider, no attachment work already supplying the
 * evidence, and no connected-app turn to preserve. A wrong promotion costs
 * quota and latency on an answer that did not need it.
 */
export function shouldAutoRetrieve(
  intent: KirIntent,
  input: Pick<
    KirTurnInput,
    'webSearch' | 'searchConfigured' | 'hasConnectedAppTurn' | 'hasAttachments'
  >,
): boolean {
  if (input.webSearch) return false;
  if (!input.searchConfigured) return false;
  if (input.hasConnectedAppTurn) return false;
  if (input.hasAttachments) return false;
  if (intent.ambiguity === 'needs_clarification') return false;
  if (intent.category === 'coding' || intent.category === 'mathematics') return false;
  if (intent.risk === 'high' && intent.category === 'conversation') return false;
  return intent.evidenceNeed === 'required' && intent.needsFreshness;
}
