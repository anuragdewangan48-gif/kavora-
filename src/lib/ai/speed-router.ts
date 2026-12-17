import type { ChatMessage } from '@/lib/ai/types';

// ============================================================================
// Speed router
//
// Decides how much machinery one chat turn deserves before any provider is
// called: the lane tier (`fast` = cheapest model per provider, `balanced` =
// default profile-grade model, `deep` = deep/Pro model), the first-token budget
// a single lane gets before the
// engine fails over, the output budget, the thinking depth, and whether the
// built-in lane may run network lookups first.
//
// Two failure modes the previous single-regex classifier had, both fixed here:
// - Shallow routing: a short but genuinely hard question ("explain the
//   implications of the CAP theorem for a multi-region payment system") matched
//   no keyword, so it ran on the cheapest model with a 1536-token cap.
// - Wasted latency: every `deep` turn got 25s first-token budgets, `high`
//   thinking, and a live-intelligence fetch — even a Pro user asking for the
//   capital of France, or a code refactor that no web lookup can help with.
//
// The module is pure (no I/O, types-only import) so it is safe to bundle for
// the browser and trivial to test.
// ============================================================================

export type SpeedTier = 'fast' | 'balanced' | 'deep';
export type ThinkingLevel = 'minimal' | 'low' | 'high';

/** Coarse difficulty of the latest turn. `complex` goes deep; ordinary profile routing is selected separately. */
export type ComplexityBand = 'simple' | 'moderate' | 'complex';

export interface SpeedPlan {
  tier: SpeedTier;
  /**
   * Hard budget for the first upstream chunk from ONE provider lane before the
   * engine abandons it and fails over. Generous enough for a healthy lane that
   * is still (silently) thinking, tight enough that a stalled lane is skipped.
   */
  firstTokenMs: number;
  /**
   * Time to first token a healthy lane should meet for this plan. A target for
   * telemetry and the "generating…" UI state — never a timeout.
   */
  firstTokenTargetMs: number;
  /**
   * Ceiling a complete answer at this plan should fit inside (first token plus
   * decode). Reported separately from the first-token target so latency
   * regressions can be attributed to the right phase.
   */
  totalTargetMs: number;
  maxOutputTokens: number;
  thinkingLevel: ThinkingLevel;
  /** Allow network tool lookups (live intelligence) before answering. */
  allowNetworkTools: boolean;
  /** Force a short connected-tool command onto the fast provider lane. */
  fastRoute?: true;
}

export interface SpeedClassification {
  /** The latest user turn, trimmed. */
  text: string;
  charCount: number;
  wordCount: number;
  /** Normalized 0..1; thresholds map it to {@link ComplexityBand}. */
  complexityScore: number;
  /** {@link complexityScore} without the inherited weight of the previous answer. */
  turnScore: number;
  complexity: ComplexityBand;
  /** Lexical signals that fired, for telemetry and focused tests. */
  signals: string[];
  /** A short direct request to use a connected app or web search tool. */
  isToolCommand: boolean;
  instantKind: 'greeting' | 'thanks' | null;
  hasCodeBlock: boolean;
  hasUrl: boolean;
  /** Short turn that leans on the previous answer ("why?", "now in Python"). */
  isFollowUp: boolean;
  /**
   * The answer depends on outside reference facts (history, people, releases,
   * prices, news) that the built-in lane grounds better with a lookup than from
   * parametric memory. False for offline work such as writing or refactoring.
   */
  needsLiveFacts: boolean;
  /**
   * Stricter subset of {@link needsLiveFacts}: facts that may have changed since
   * training (prices, scores, "latest", "today"). Worth a lookup even on the
   * fast lane, because a stale answer is worse than a slightly later one.
   */
  needsCurrentFacts: boolean;
}

// ----------------------------------------------------------------------------
// Lexical signals
// ----------------------------------------------------------------------------

const INSTANT_PATTERN =
  /^\s*(?:(?:hi+|hello+|hey+|yo+|sup|hola|namaste)(?:\s+(?:kavora|there|bro|sir|bhai|buddy|dude|man|boss|dear|friend|yaar))*|good\s+(?:morning|afternoon|evening|night)(?:\s+kavora)?|how\s+are\s+you|what(?:'s|\s+is)\s+up|thanks?(?:\s+(?:you|a\s+lot|so\s+much|very\s+much|again))*|thx|who\s+are\s+you|what\s+are\s+you|what\s+can\s+you\s+do)\s*[!?.]*\s*$/i;
const PLEASANTRY_EMOJI_PATTERN =
  /[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\p{Variation_Selector}\u200d\u20e3]/gu;
const THANKS_PATTERN = /^\s*(?:thanks?|thx)/i;

const FENCED_CODE_PATTERN = /(?:^|\n)\s*(?:```|~~~)/;
const URL_PATTERN = /\bhttps?:\/\/[^\s<>"')\]]+/i;
const LANGUAGE_PATTERN =
  /\b(?:typescript|javascript|python|rust|golang|java|c\+\+|c#|kotlin|swift|ruby|php|sql|react|next\.js|vue|svelte|html|css|tailwind|bash|shell|powershell|yaml|dockerfile|kubernetes|terraform)\b/i;
const CODE_NOUN_PATTERN =
  /\b(?:code|function|script|program|component|hook|class|module|api|endpoint|query|regex|unit\s+tests?|types?|interfaces?|algorithm|app|page|widget|snippet|bug|error|exception|stack\s+trace|compile[sr]?)\b/i;
const CODE_VERB_PATTERN =
  /\b(?:write|implement|generate|refactor|debug|fix|optimi[sz]e|convert|rewrite|review|test|deploy)\b/i;

/** Deliberation-heavy math. Statistical/ML nouns live in the domain pattern so they are not double counted. */
const MATH_PATTERN =
  /\b(?:solve|prove|proof|derive|derivation|calculate|compute|simplif\w+|integrat\w+|derivative|differential\s+equation|matrix|determinant|eigen(?:value|vector)|linear\s+programming|lemma|integral|limit\s+as|gcd|lcm|prime|factorial|permutation|logarithm|exponent|polynomial|quadratic|calculus|algebra|trigonometr\w+|irrational)\b|(?:\d\s*[+\-*/^]\s*\d)|[∑∏√∞≈≠≤≥∫∂π]/i;
const PROOF_PATTERN =
  /\b(?:prove|proof|derive|derivation|show\s+that|demonstrate\s+that|step[- ]by[- ]step)\b/i;

/** Prompts whose answer quality depends on deliberation, not lookup or recall. */
const ANALYTICAL_PATTERN =
  /\b(?:trade-?offs?|implications?|pros\s+and\s+cons|root\s+cause|why\s+(?:does|do|did|is|are|was|were|would|should|can|might)\b|evaluate|assess|analy[sz]e|critique|audit|in\s+detail|in\s+depth|deep\s+dive|edge\s+cases?|design\s+(?:a|an|the|me)\b|architecture\s+(?:for|of)|which\s+(?:approach|option|one)\s+is\s+better|should\s+(?:i|we)\s+(?:use|choose|pick|go\s+with)|compare\s.{1,80}?\b(?:vs\.?|versus|with|and|or|to)\b|recommend\s+(?:a\s+|an\s+|the\s+|me\s+)?(?:approach|strategy|architecture|design|model|stack|plan|way)|review|list\s+(?:the\s+)?(?:risks?|pros\s+and\s+cons|steps?))\b/i;

/** Openers that ask for an explanation; a weak depth signal on its own. */
const EXPLANATORY_PATTERN =
  /^\s*(?:please[,\s]+|can\s+you\s+|could\s+you\s+|would\s+you\s+|kavora[,\s]+)?(?:explain|describe|show\s+me|tell\s+me|teach|walk\s+me\s+through|what(?:'s|\s+(?:is|are|was|were|does|do))|who(?:'s|\s+(?:is|was|are|were))|when\s+(?:did|was|is|were)|where\s+(?:is|was|are)|how\s+(?:does|do|did|can|would|should|come|is|are|long|much|many)|why\s+(?:is|are|do|does|did|would|should|can)|compare|overview\s+of|history\s+of)\b/i;

/** Technical and analytical subject matter: a strong model pays off here. */
const DOMAIN_PATTERN =
  /\b(?:architect(?:ure|ural)?|distributed|consensus|consistency|cap\s+theorem|scalab\w+|microservices?|event[- ]driven|cqrs|sharding|replication|concurren\w+|race\s+condition|deadlock|isolation\s+level|transactions?|postgres(?:ql)?|mysql|database\s+schema|api\s+design|system\s+design|latency|throughput|oauth|jwt|encryption|cryptography|algorithms?|complexity|big[- ]o|recursi\w+|machine\s+learning|neural|statistics?|probability|regression|theorem|quantum|thermodynam\w+|genom\w+|pharmacolog\w+|macroeconom\w+|monetary\s+policy|valuation|portfolio|inflation|relativity|entropy|electromagnet\w+|photosynthesis|neuroscien\w+|cognitive|epidemiolog\w+|climate\s+model|bayesian|logistic\s+regression|rate\s+limit\w*|load\s+balanc\w*|multi[- ]tenan\w+|idempoten\w+|backpressure)\b/i;

const LIST_PATTERN = /(?:^|\n)\s*(?:\d+[.)]|[-*•])\s+/m;
const CONSTRAINT_PATTERN =
  /\b(?:must|should|also|additionally|make sure|ensure|without|never|always|require|requirements?|constraints?|assuming|given that)\b/gi;

/** Short turns that only make sense against the previous answer. */
const FOLLOW_UP_PATTERN =
  /^\s*(?:(?:and|also|but|then|now|so|ok(?:ay)?|please)\s+)?(?:(?:it|that|this|these|those|them|the\s+same|the\s+above|everything|continue|go\s+on|keep\s+going|do\s+(?:that|it|so|the\s+same)|why|how\s+come|more|expand|elaborate|shorter|longer|again|same|yes|no|yep|nope|sure|ok(?:ay)?|can\s+you\s+(?:also\s+)?(?:do|make|rewrite|convert|translate|change|update|fix|add|remove|explain)|rewrite|convert|translate|refactor|redo|recreate|update|change)\b.*|in\s+[a-z+#.]+\s*(?:instead\s*)?[?.!]*)$/i;
const REWRITE_VERB_PATTERN =
  /\b(?:rewrite|convert|translate|refactor|redo|recreate|port|migrate|update|change)\b/i;

/**
 * Facts that may have moved since training (prices, releases, news, versions).
 * These deserve a lookup even on the fast lane: a stale answer is worse than a
 * slightly later one.
 */
const CURRENT_FACTS_PATTERN =
  /\b(?:latest|recent|news|today|tonight|tomorrow|currently|current|now|this\s+(?:week|month|year)|price[sd]?|weather|score[sd]?|release[sd]?|version[sd]?|exchange\s+rate|stock|crypto|forecast|election|live)\b/i;

/**
 * Reference questions (people, places, history, research) where the built-in
 * lane writes a better answer with a live-intelligence lookup than from
 * parametric memory alone. Deliberately excludes bare "what is"/"explain":
 * those are as often conceptual (and best answered by thinking) as factual.
 */
const LIVE_FACTS_PATTERN =
  /\b(?:latest|recent|news|today|tonight|tomorrow|currently|current|now|this\s+(?:week|month|year)|price[sd]?|weather|score[sd]?|release[sd]?|version[sd]?|who\s+(?:is|was|are|were)|when\s+(?:did|was|is|were)|where\s+(?:is|was|are)|history\s+of|overview|research|wikipedia|webassembly|wasm|what\s+is\s+(?:the\s+)?cap\s+theorem|tell\s+me\s+about|forecast|election|tournament|stock|crypto|exchange\s+rate|20[2-9]\d|203\d)\b/i;

/** Work a model does entirely offline; a network lookup only delays it. */
const OFFLINE_WORK_PATTERN =
  /\b(?:write|implement|refactor|debug|rewrite|convert|translate|summarize|summarise|proofread|rephrase|compose|draft|paraphrase|fix|rename|format|reformat|generate)\b/i;

/** Short imperative requests that delegate the lookup to a connected tool. */
const TOOL_PROVIDER_PATTERN =
  /\b(?:github|git\s*hub|repos?itories?|repos?|linear|supabase|vercel|figma)\b/i;
const TOOL_COMMAND_PATTERN =
  /^\s*(?:(?:please|can\s+you|could\s+you)\s+)?(?:check|list|show|find|fetch|get|search|look\s+up|open|summari[sz]e|what\s+are\s+my)\b/i;
const WEB_SEARCH_COMMAND_PATTERN =
  /^\s*(?:(?:please|can\s+you|could\s+you)\s+)?search\s+(?:the\s+)?web\b/i;
const TOOL_COMMAND_MAX_WORDS = 24;

// ----------------------------------------------------------------------------
// Thresholds
// ----------------------------------------------------------------------------

const COMPLEXITY_MODERATE_AT = 0.3;
const COMPLEXITY_COMPLEX_AT = 0.45;
/** Above this a deep turn gets `high` thinking even without the user toggle. */
const COMPLEXITY_VERY_COMPLEX_AT = 0.75;

/** Per-lane first-chunk budgets (ms). A healthy lane answers well inside these. */
const FIRST_TOKEN_BUDGET_MS = {
  fast: 9_000,
  balanced: 12_000,
  deepStandardThinking: 18_000,
  // Explicit Deep Reasoning may spend time deliberating before its first token.
  deepHighThinking: 35_000,
  webSearch: 15_000,
} as const;

/** Output caps (tokens). Caps guard against truncation/runaway; they never slow a healthy answer. */
const OUTPUT_TOKENS = {
  fastSimple: 1_536,
  balancedSimple: 3_072,
  balancedModerate: 4_096,
  fastModerate: 3_072,
  webSearch: 3_072,
  deep: 8_192,
  /** The Light profile is "concise answers"; give it room without inviting an essay. */
  deepLight: 4_096,
} as const;

/** Service objectives for telemetry and the generating UI state (ms). */
const TARGETS = {
  fastSimple: { firstTokenMs: 1_500, totalMs: 12_000 },
  balancedSimple: { firstTokenMs: 2_000, totalMs: 20_000 },
  balancedModerate: { firstTokenMs: 2_500, totalMs: 25_000 },
  fastModerate: { firstTokenMs: 1_500, totalMs: 15_000 },
  deepStandardThinking: { firstTokenMs: 2_500, totalMs: 45_000 },
  deepHighThinking: { firstTokenMs: 6_000, totalMs: 60_000 },
  webSearch: { firstTokenMs: 6_000, totalMs: 45_000 },
} as const;

const FOLLOW_UP_MAX_WORDS = 24;
/** Previous answers at least this long are substantive context for a follow-up. */
const SUBSTANTIAL_ANSWER_CHARS = 600;
/** Length at which the length term saturates; longer pastes do not make a turn deeper by themselves. */
const LENGTH_SATURATION_CHARS = 2_000;
const WORD_SATURATION_COUNT = 220;

// ----------------------------------------------------------------------------
// Classification
// ----------------------------------------------------------------------------

export function latestUserText(messages: ChatMessage[]): string {
  const index = latestUserIndex(messages);
  return index < 0 ? '' : (messages[index]!.content ?? '').trim();
}

function latestUserIndex(messages: ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role === 'user') return i;
  }
  return -1;
}

/** The assistant answer directly preceding the latest user turn, if any. */
function previousAssistantText(messages: ChatMessage[], userIndex: number): string {
  for (let i = userIndex - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role === 'assistant') return message.content ?? '';
  }
  return '';
}

function countWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function countMatches(text: string, pattern: RegExp): number {
  return Array.from(text.matchAll(pattern)).length;
}

export function instantKind(messages: ChatMessage[]): 'greeting' | 'thanks' | null {
  const text = latestUserText(messages);
  if (text.length > 48) return null;
  // Emojis are affective punctuation in a pleasantry, not evidence that it
  // needs research. Strip full Unicode emoji sequences before exact matching.
  const normalized = text.replace(PLEASANTRY_EMOJI_PATTERN, '').replace(/\s+/g, ' ').trim();
  if (!normalized || !INSTANT_PATTERN.test(normalized)) return null;
  return THANKS_PATTERN.test(normalized) ? 'thanks' : 'greeting';
}

/**
 * Classify the latest user turn for speed routing: pleasantries, complexity
 * band, follow-up status, and whether live facts would improve the answer.
 * Pure and synchronous; safe to call on every request.
 */
export function classifySpeed(messages: ChatMessage[]): SpeedClassification {
  const userIndex = latestUserIndex(messages);
  const text = userIndex < 0 ? '' : (messages[userIndex]!.content ?? '').trim();
  const charCount = text.length;
  const wordCount = countWords(text);
  const signals: string[] = [];

  const instant = instantKind(messages);
  const hasCodeBlock = FENCED_CODE_PATTERN.test(text);
  const hasUrl = URL_PATTERN.test(text);
  const languageHit = LANGUAGE_PATTERN.test(text);
  const codeVerbHit = CODE_VERB_PATTERN.test(text);
  const codeNounHit = CODE_NOUN_PATTERN.test(text);
  const codeIntent = hasCodeBlock || languageHit || (codeVerbHit && codeNounHit);
  const mathHit = MATH_PATTERN.test(text);
  const proofHit = PROOF_PATTERN.test(text);
  const analyticalHit = ANALYTICAL_PATTERN.test(text);
  const explanatoryHit = EXPLANATORY_PATTERN.test(text);
  const domainHit = DOMAIN_PATTERN.test(text);
  const offlineWork = OFFLINE_WORK_PATTERN.test(text);
  const currentFacts = CURRENT_FACTS_PATTERN.test(text);
  const liveFacts = LIVE_FACTS_PATTERN.test(text);
  const isToolCommand =
    wordCount > 0 &&
    wordCount <= TOOL_COMMAND_MAX_WORDS &&
    !hasCodeBlock &&
    !hasUrl &&
    !codeIntent &&
    !analyticalHit &&
    (!explanatoryHit || /^\s*what\s+are\s+my\b/i.test(text)) &&
    (WEB_SEARCH_COMMAND_PATTERN.test(text) ||
      (TOOL_PROVIDER_PATTERN.test(text) && TOOL_COMMAND_PATTERN.test(text)));

  if (instant) signals.push(instant === 'thanks' ? 'thanks' : 'greeting');
  if (isToolCommand) signals.push('tool-command');
  if (hasCodeBlock) signals.push('code-block');
  else if (languageHit || (codeVerbHit && codeNounHit)) signals.push('code');
  if (mathHit) signals.push(proofHit ? 'proof' : 'math');
  if (analyticalHit) signals.push('analytical');
  if (domainHit) signals.push('domain');
  if (explanatoryHit) signals.push('explanatory');
  if (hasUrl) signals.push('url');
  if (currentFacts) signals.push('current-facts');
  else if (liveFacts) signals.push('live-facts');

  // Follow-ups: a short turn that leans on the previous answer inherits some of
  // that answer's weight, so "now convert it to Python" after a 200-line
  // component is not answered by the cheapest model with a 1536-token cap.
  const previousAssistant = userIndex < 0 ? '' : previousAssistantText(messages, userIndex);
  const isFollowUp =
    Boolean(previousAssistant) &&
    wordCount > 0 &&
    wordCount <= FOLLOW_UP_MAX_WORDS &&
    FOLLOW_UP_PATTERN.test(text);
  let threadTerm = 0;
  let moderateFloor = false;
  if (isFollowUp) {
    if (FENCED_CODE_PATTERN.test(previousAssistant)) {
      // A rewrite/translation request over prior code must reproduce that code,
      // so it inherits the weight of the answer it transforms.
      threadTerm = 0.3 + (REWRITE_VERB_PATTERN.test(text) || languageHit ? 0.15 : 0);
      signals.push('thread-code');
    } else if (previousAssistant.trim().length >= SUBSTANTIAL_ANSWER_CHARS) {
      moderateFloor = true;
      signals.push('thread-context');
    }
  }

  // Complexity: a bounded blend of structural and lexical signals. Each term is
  // capped so neither a single keyword nor a long paste can dominate.
  const lengthTerm = clamp01(Math.log1p(charCount) / Math.log1p(LENGTH_SATURATION_CHARS));
  const wordTerm = clamp01(wordCount / WORD_SATURATION_COUNT);
  const codeTerm = hasCodeBlock ? 0.3 : codeIntent ? 0.15 : 0;
  const mathTerm = mathHit ? 0.2 : 0;
  const proofTerm = mathHit && proofHit ? 0.2 : 0;
  const analyticalTerm = analyticalHit ? 0.2 : 0;
  const explanatoryTerm = explanatoryHit ? 0.08 : 0;
  const domainTerm = domainHit ? 0.15 : 0;
  const listTerm = LIST_PATTERN.test(text) ? 0.08 : 0;
  const constraintTerm = Math.min(0.12, countMatches(text, CONSTRAINT_PATTERN) * 0.04);
  const questionTerm = Math.min(0.08, countMatches(text, /\?/g) * 0.04);
  const liveFactsTerm = currentFacts ? 0.1 : 0;

  // The turn on its own; thread context is added on top but never makes the
  // turn "very complex" on its own (a short rewrite cue is not a hard problem).
  const turnScore = clamp01(
    0.3 * lengthTerm +
      0.1 * wordTerm +
      codeTerm +
      mathTerm +
      proofTerm +
      analyticalTerm +
      explanatoryTerm +
      domainTerm +
      listTerm +
      constraintTerm +
      questionTerm +
      liveFactsTerm,
  );
  const complexityScore = clamp01(turnScore + threadTerm);

  let complexity: ComplexityBand;
  if (complexityScore >= COMPLEXITY_COMPLEX_AT) complexity = 'complex';
  else if (complexityScore >= COMPLEXITY_MODERATE_AT || moderateFloor) complexity = 'moderate';
  else complexity = 'simple';

  // A lookup only helps when the answer depends on outside facts. Code,
  // rewriting, translation and summaries are produced from the prompt itself.
  const lookupSafe = !hasCodeBlock && !offlineWork;
  const needsLiveFacts = liveFacts && lookupSafe;
  const needsCurrentFacts = currentFacts && lookupSafe;

  return {
    text,
    charCount,
    wordCount,
    complexityScore,
    turnScore,
    complexity,
    signals: [...new Set(signals)],
    isToolCommand,
    instantKind: instant,
    hasCodeBlock,
    hasUrl,
    isFollowUp,
    needsLiveFacts,
    needsCurrentFacts,
  };
}

/** Deep turns that warrant `high` thinking even without the extended-thinking toggle. */
function warrantsHighThinking(classification: SpeedClassification): boolean {
  const { signals, hasCodeBlock, turnScore } = classification;
  const proof = signals.includes('proof');
  const analytical = signals.includes('analytical');
  return turnScore >= COMPLEXITY_VERY_COMPLEX_AT || proof || (hasCodeBlock && analytical);
}

// ----------------------------------------------------------------------------
// Planning
// ----------------------------------------------------------------------------

export interface PlanSpeedInput {
  messages: ChatMessage[];
  extendedThinking: boolean;
  modelId: string;
  webSearch?: boolean;
  /** Keep attachment turns out of the text-only fast path. */
  hasAttachments?: boolean;
}

/**
 * Decide the speed plan for one turn.
 *
 * Precedence: web search > attachment-free pleasantries on the fast lane > explicit
 * extended thinking or the Pro profile (the user asked for the deep model) > prompt complexity.
 * Default Kavora uses a balanced, profile-grade lane; Light uses fast, while
 * Pro, Think, and genuinely complex turns use the deep lane.
 *
 * Web-search turns keep their plan unchanged: the engine runs them on the deep
 * lane ordering with search-grounded synthesis, and a lookup before the model
 * would only duplicate the search.
 */
export function planSpeed(input: PlanSpeedInput): SpeedPlan {
  if (input.webSearch) {
    const highThinking = input.extendedThinking;

    return {
      tier: highThinking ? 'deep' : 'fast',
      firstTokenMs: highThinking
        ? FIRST_TOKEN_BUDGET_MS.deepHighThinking
        : FIRST_TOKEN_BUDGET_MS.webSearch,
      firstTokenTargetMs: highThinking
        ? TARGETS.deepHighThinking.firstTokenMs
        : TARGETS.webSearch.firstTokenMs,
      totalTargetMs: highThinking ? TARGETS.deepHighThinking.totalMs : TARGETS.webSearch.totalMs,
      maxOutputTokens: highThinking ? OUTPUT_TOKENS.deep : OUTPUT_TOKENS.webSearch,
      thinkingLevel: highThinking ? 'high' : 'low',
      allowNetworkTools: false,
    };
  }

  const classification = classifySpeed(input.messages);

  // Keep pleasantries fast and off the lookup path, but let the model answer in context.
  if (!input.extendedThinking && !input.hasAttachments && classification.instantKind) {
    return {
      tier: 'fast',
      firstTokenMs: FIRST_TOKEN_BUDGET_MS.fast,
      firstTokenTargetMs: TARGETS.fastSimple.firstTokenMs,
      totalTargetMs: TARGETS.fastSimple.totalMs,
      maxOutputTokens: OUTPUT_TOKENS.fastSimple,
      thinkingLevel: 'minimal',
      allowNetworkTools: false,
    };
  }

  // A short tool request delegates the expensive lookup to the provider tool;
  // the language model only needs to select that tool and summarize its result.
  // Honor an explicit deep-thinking request, but do not route a routine command
  // through the Pro/deep lane just because the user's profile is set to Pro.
  if (!input.extendedThinking && classification.isToolCommand) {
    return {
      tier: 'fast',
      firstTokenMs: FIRST_TOKEN_BUDGET_MS.fast,
      firstTokenTargetMs: TARGETS.fastSimple.firstTokenMs,
      totalTargetMs: TARGETS.fastSimple.totalMs,
      maxOutputTokens: OUTPUT_TOKENS.fastSimple,
      thinkingLevel: 'minimal',
      allowNetworkTools: classification.needsCurrentFacts,
      fastRoute: true,
    };
  }

  const lightProfile = input.modelId === 'kavora-light';
  const deep =
    input.extendedThinking ||
    input.modelId === 'kavora-pro' ||
    classification.complexity === 'complex';

  // The Light profile is the "fast response" choice: honor the toggle, but never
  // add silent deliberation the user did not ask for.
  const highThinking =
    input.extendedThinking || (!lightProfile && deep && warrantsHighThinking(classification));

  if (deep) {
    return {
      tier: 'deep',
      firstTokenMs: highThinking
        ? FIRST_TOKEN_BUDGET_MS.deepHighThinking
        : FIRST_TOKEN_BUDGET_MS.deepStandardThinking,
      firstTokenTargetMs: highThinking
        ? TARGETS.deepHighThinking.firstTokenMs
        : TARGETS.deepStandardThinking.firstTokenMs,
      totalTargetMs: highThinking
        ? TARGETS.deepHighThinking.totalMs
        : TARGETS.deepStandardThinking.totalMs,
      maxOutputTokens: lightProfile ? OUTPUT_TOKENS.deepLight : OUTPUT_TOKENS.deep,
      thinkingLevel: highThinking ? 'high' : 'low',
      // Only the built-in keyless lane acts on this flag (BYOK/server lanes never
      // run pre-answer lookups), so gate it on the turn actually needing facts.
      allowNetworkTools: classification.needsLiveFacts,
    };
  }

  // The default Kavora profile is quality-first. Only Light deliberately
  // chooses the smallest/fastest model lane for ordinary turns.
  if (!lightProfile) {
    const moderate = classification.complexity === 'moderate';
    return {
      tier: 'balanced',
      firstTokenMs: FIRST_TOKEN_BUDGET_MS.balanced,
      firstTokenTargetMs: moderate
        ? TARGETS.balancedModerate.firstTokenMs
        : TARGETS.balancedSimple.firstTokenMs,
      totalTargetMs: moderate
        ? TARGETS.balancedModerate.totalMs
        : TARGETS.balancedSimple.totalMs,
      maxOutputTokens: moderate
        ? OUTPUT_TOKENS.balancedModerate
        : OUTPUT_TOKENS.balancedSimple,
      thinkingLevel: 'low',
      allowNetworkTools: classification.needsCurrentFacts,
    };
  }

  const moderate = classification.complexity === 'moderate';
  return {
    tier: 'fast',
    firstTokenMs: FIRST_TOKEN_BUDGET_MS.fast,
    firstTokenTargetMs: TARGETS.fastSimple.firstTokenMs,
    totalTargetMs: moderate ? TARGETS.fastModerate.totalMs : TARGETS.fastSimple.totalMs,
    maxOutputTokens: moderate ? OUTPUT_TOKENS.fastModerate : OUTPUT_TOKENS.fastSimple,
    thinkingLevel: moderate ? 'low' : 'minimal',
    // A question about something that changes (prices, releases, scores) is
    // worth the lookup even on the fast lane; everything else stays offline.
    allowNetworkTools: classification.needsCurrentFacts,
  };
}
