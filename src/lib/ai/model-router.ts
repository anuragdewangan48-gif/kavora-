import {
  documentedReasoningModel,
  isProvider,
  providers,
  streamProvider,
  supportsDocumentedReasoning,
  type Connection,
  type Provider,
  type ProviderUsage,
} from '@/lib/ai/provider-client';
import type { ChatMessage, ModelId } from '@/lib/ai/types';
import type { ResponseStylePreference } from '@/lib/ai/validation';
import { getPinnedModel } from '@/lib/models';

// ============================================================================
// Multi-model router ("Frankenstein" routing)
//
// Kavora talks to several upstream model families. A single model is never the
// right answer for every turn: a UI component wants a frontier coding model, a
// multi-step proof wants a reasoning model, and "hey, fix this typo" wants the
// fastest inference lane available. This module classifies the incoming prompt
// (intent, modality, complexity), folds in the user's settings, and produces an
// ordered lane list plus a latency budget. `streamWithFailover` executes those
// lanes with a hard time-to-first-token budget so a slow primary is skipped
// before the user ever notices.
//
// The module is pure (no I/O at import time) and safe to bundle for the
// browser, so the speculative-input hook can reuse the same classification and
// similarity primitives that the server uses.
// ============================================================================

/** Time-to-first-token budget for one provider lane before failing over. */
export const TTFT_FAILOVER_MS = 2_500;
/** Semantic similarity a submitted prompt needs to hit a speculative cache entry. */
export const SIMILARITY_THRESHOLD = 0.88;

export type IntentCategory =
  | 'code'
  | 'ui'
  | 'architecture'
  | 'math'
  | 'reasoning'
  | 'research'
  | 'translation'
  | 'summarize'
  | 'edit'
  | 'greeting'
  | 'chat';

export type PromptModality = 'text' | 'code' | 'math' | 'document' | 'web';

export type ComplexityLevel = 'trivial' | 'simple' | 'moderate' | 'complex' | 'very-complex';

/** Routing tier: the family of model the turn should be answered by. */
export type ModelTier = 'fast' | 'balanced' | 'code' | 'reasoning' | 'research';

export type RouterMessage = { role: 'system' | 'user' | 'assistant'; content: string };

export interface PromptAnalysis {
  /** The prompt the classification ran on (latest user turn, trimmed). */
  text: string;
  charCount: number;
  wordCount: number;
  intent: IntentCategory;
  modality: PromptModality;
  complexity: ComplexityLevel;
  /** Normalized 0..1 score; thresholds map it to {@link ComplexityLevel}. */
  complexityScore: number;
  /** Which lexical signals fired, for telemetry and debugging. */
  signals: string[];
  isGreeting: boolean;
  isThanks: boolean;
  isFollowUp: boolean;
  needsCode: boolean;
  needsMath: boolean;
  hasCodeBlock: boolean;
  hasUrl: boolean;
  /** True when the prompt is too short or conversational to be worth a model call. */
  isTrivial: boolean;
}

export interface UserRoutingSettings {
  extendedThinking?: boolean;
  webSearch?: boolean;
  responseStyle?: ResponseStylePreference;
}

export interface AnalyzePromptInput {
  prompt: string;
  /** Earlier turns, used only for follow-up detection. */
  history?: readonly ChatMessage[];
  settings?: UserRoutingSettings;
}

/** One concrete upstream model the router may use. */
export interface ModelTarget {
  provider: Provider;
  model: string;
  tier: ModelTier;
  /** Human-readable label for telemetry ("Claude Sonnet 4.6"). */
  label: string;
  /** Advertised decode speed; used only for lane ordering inside a tier. */
  tokensPerSecond: number;
  /** Typical time-to-first-token on a warm connection. */
  estimatedTtftMs: number;
  /** Provider/model supports an extended thinking budget. */
  supportsThinking: boolean;
  /** Reasoning models (o-series, R1) reject sampling parameters. */
  supportsTemperature: boolean;
  maxOutputTokens: number;
}

export interface RouteDecision {
  analysis: PromptAnalysis;
  /** Ordered candidates: primary first, then failover lanes. */
  targets: readonly ModelTarget[];
  primary: ModelTarget;
  secondary: ModelTarget;
  /** ms allowed for the first token from the primary before failing over. */
  failoverAfterMs: number;
  maxOutputTokens: number;
  thinkingLevel: 'minimal' | 'low' | 'high';
  temperature: number | undefined;
  /** Whether the turn should skip the model entirely (greetings, thanks). */
  instant: boolean;
  /** Short, user-safe explanation of why this lane order was chosen. */
  rationale: string;
  /** True when targets are an exact picker selection, not automatic failover. */
  pinSelectedModel?: boolean;
}

export interface RouteInput {
  prompt: string;
  history?: readonly ChatMessage[];
  settings?: UserRoutingSettings;
  modelId?: string;
  /** Derived by server validation; never trusted as a standalone client flag. */
  pinSelectedModel?: boolean;
}

export type LaneSwitchReason = 'first-token' | 'ttft-exceeded' | 'error';

export interface LaneSwitchInfo {
  lane: Connection;
  index: number;
  reason: LaneSwitchReason;
  ttftMs?: number;
  error?: string;
}

export interface FailoverStreamOptions {
  /** Time-to-first-token budget per lane (default {@link TTFT_FAILOVER_MS}). */
  ttftBudgetMs?: number;
  maxOutputTokens?: number;
  temperature?: number | undefined;
  modelId?: ModelId;
  extendedThinking?: boolean;
  thinkingLevel?: 'minimal' | 'low' | 'high';
  fetchImpl?: typeof fetch;
  onUsage?: (usage: ProviderUsage) => void;
  onFinish?: (reason: 'length' | 'stop' | 'other') => void;
  /** Observes every lane change; the caller can surface it as a progress step. */
  onLane?: (info: LaneSwitchInfo) => void;
  /** Clock override for deterministic tests. */
  now?: () => number;
  /** Stream implementation override (tests). Defaults to {@link streamProvider}. */
  streamImpl?: typeof streamProvider;
}

// ----------------------------------------------------------------------------
// Lexical signals
// ----------------------------------------------------------------------------

const GREETING_PATTERN =
  /^\s*(?:(?:hi+|hello+|hey+|yo+|sup|hola|namaste)(?:\s+(?:kavora|there|friend|friends|buddy|pal|guys|everyone))?|good\s+(?:morning|afternoon|evening|night)(?:\s+kavora)?|how\s+are\s+you|what's\s+up|who\s+are\s+you|what\s+are\s+you|what\s+can\s+you\s+do)\s*[!?.]*\s*$/i;
const THANKS_PATTERN =
  /^\s*(?:thanks?|thx|ty|thank\s+you|cheers|appreciate\s+it)(?:\s+(?:kavora|a\s+lot|so\s+much|very\s+much))?\s*[!?.]*\s*$/i;

const CODE_FENCE_PATTERN = /```[\s\S]*?```|`[^`\n]+`/;
const URL_PATTERN = /\bhttps?:\/\/[^\s<>"')\]]+/i;
const ATTACHMENT_PATTERN = /\bAttached context \(/i;

const CODE_SIGNALS: Array<[IntentCategory, RegExp]> = [
  [
    'code',
    /\b(?:code\s+(?:block|snippet|sample|example)|generate\s+(?:a\s+)?(?:component|widget|page|app|script|function|class|module|api)|build\s+me\b|write\s+(?:me\s+)?(?:a\s+|an\s+|the\s+)?[\w+-]*(?:script|program|function|component|hook|endpoint|api|query|regex|test|class|module|app|page))\b/i,
  ],
  [
    'ui',
    /\b(?:ui|ux|css|tailwind|react|component|jsx|tsx|html|stylesheet|layout|responsive|design\s+system|shadcn|animation|hover|dark\s+mode|theme|accessib\w*|aria-|viewport)\b/i,
  ],
  [
    'architecture',
    /\b(?:architect(?:ure|ural)?|system\s+design|scalab\w+|microservices?|event[- ]driven|cqrs|event\s+sourcing|distributed|consensus|replication|sharding|caching\s+layer|message\s+queue|kafka|postgres|database\s+schema|api\s+design|design\s+(?:doc|a\s+(?:system|service|api))|trade-?offs?|high[- ]availability|rate\s+limit\w*|load\s+balanc\w*)\b/i,
  ],
  [
    'code',
    /\b(?:debug|refactor|implement|typescript|javascript|python|rust|golang|java|c\+\+|sql|regex(?:es)?|unit\s+tests?|type\s+error|compilation\s+error|won'?t\s+compile|fails?\s+to\s+compile|stack\s+trace|exception|null\s+pointer|memory\s+leak|optimi[sz]e\s+(?:this|the)\s+(?:code|function|query)|algorithm|big[- ]o|time\s+complexity|recursion|binary\s+(?:search|tree)|linked\s+list|hash\s+map|await\s+[\w(]|async\s+(?:function|\(|\w+\s*=>)|new\s+Promise|Promise\.(?:all|race|resolve|reject)|fetch\s*\(|import\s+[\w{*]|export\s+(?:default|const|function|class|interface|type)\b|def\s+\w+\(|function\s*\(|const\s+\w+\s*=\s*(?:async\s*)?\(|class\s+\w+\s*[:{]|\bclass\s+\w+\s+extends\b)\b/i,
  ],
];

const MATH_SIGNALS: RegExp[] = [
  /\b(?:solve|prove|proof|derive|derivation|calculate|compute|evaluate|simplif\w+|integra\w+|derivative|differential\s+equation|matrix|determinant|eigen(?:value|vector)|probability|statistics|bayes|regression|optimi[sz]ation|linear\s+programming|theorem|lemma|integral|limit\s+as|sum\s+of|product\s+of|gcd|lcm|prime|factorial|permutation|combination|logarithm|exponent|polynomial|quadratic|vector|calculus|algebra|geometry|trigonometr\w+)\b/i,
  /(?:\d\s*[+\-*/^]\s*\d)|[∑∏√∞≈≠≤≥∫∂π]|\b[xy]\s*[=²³]\s*\d|\bo\s*\(\s*(?:n|log|n\s*log\s*n|n\s*\^?\s*\d)\s*\)/i,
];

const REASONING_SIGNALS: RegExp[] = [
  /\b(?:step[- ]by[- ]step|reason(?:ing)?\s+(?:through|about)|think\s+(?:harder|deeply|carefully)|multi[- ]step|chain\s+of\s+(?:thought|reasoning)|explain\s+(?:why|how)\s+(?:this|that|it)|root\s+cause|trade-?offs?|pros\s+and\s+cons|compare\s+.{1,60}\b(?:vs\.?|versus|with|and)\b|should\s+(?:i|we)\b|decision|plan\s+(?:out|a|the)|strateg\w+|evaluate|assess|analy[sz]e\s+(?:the\s+)?(?:impact|risk|options|alternatives)|edge\s+cases?|in\s+detail|in\s+depth|deep\s+dive)\b/i,
];

const RESEARCH_SIGNALS: RegExp[] = [
  /\b(?:latest|recent|news|today|this\s+week|current(?:ly)?|now|price|weather|release(?:d)?\s+(?:on|in)|version|documentation|who\s+is|what\s+is|when\s+did|where\s+is|research|overview\s+of|tell\s+me\s+about|history\s+of|biography|wikipedia|compare\s+.{1,60}\s+(?:20\d\d)|20\d\d)\b/i,
];

const TRANSLATION_PATTERN =
  /\b(?:translate|translation|in\s+(?:hindi|spanish|french|german|japanese|chinese|korean|arabic|urdu|bengali|tamil|telugu|marathi|gujarati|punjabi|portuguese|russian|italian)\b|how\s+do\s+you\s+say)\b/i;
const SUMMARIZE_PATTERN =
  /\b(?:summarize|summarise|summary|tl;?dr|recap|key\s+points|condense|shorten\s+this)\b/i;
const EDIT_PATTERN =
  /\b(?:fix\s+(?:the\s+)?(?:typo|grammar|spelling)|rewrite|rephrase|proofread|polish|make\s+it\s+(?:shorter|concise|punchier|formal|casual)|change\s+(?:the\s+)?tone|paraphrase|edit\s+(?:this|for))\b/i;
const FOLLOW_UP_PATTERN =
  /^\s*(?:(?:and|also|but|then|ok(?:ay)?|please)\s+)?(?:it|that|this|those|these|them|the\s+same|continue|go\s+on|keep\s+going|do\s+(?:that|it|so)|why|how|more|expand|elaborate|shorter|longer|again|same|yes|no|yep|nope|sure|ok(?:ay)?)\b/i;

const STOP_WORDS = new Set([
  'a',
  'an',
  'the',
  'and',
  'or',
  'but',
  'if',
  'then',
  'else',
  'when',
  'at',
  'by',
  'for',
  'with',
  'about',
  'against',
  'between',
  'into',
  'through',
  'during',
  'before',
  'after',
  'above',
  'below',
  'to',
  'from',
  'up',
  'down',
  'in',
  'out',
  'on',
  'off',
  'over',
  'under',
  'again',
  'further',
  'once',
  'here',
  'there',
  'where',
  'why',
  'how',
  'all',
  'any',
  'both',
  'each',
  'few',
  'more',
  'most',
  'other',
  'some',
  'such',
  'no',
  'nor',
  'not',
  'only',
  'own',
  'same',
  'so',
  'than',
  'too',
  'very',
  's',
  't',
  'can',
  'will',
  'just',
  'don',
  'should',
  'now',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'being',
  'have',
  'has',
  'had',
  'having',
  'do',
  'does',
  'did',
  'doing',
  'i',
  'me',
  'my',
  'myself',
  'we',
  'our',
  'ours',
  'you',
  'your',
  'yours',
  'he',
  'him',
  'his',
  'she',
  'her',
  'it',
  'its',
  'they',
  'them',
  'their',
  'what',
  'which',
  'who',
  'whom',
  'this',
  'that',
  'these',
  'those',
  'am',
  'of',
  'as',
  'until',
  'while',
]);

const TRAILING_FUNCTION_WORDS = new Set([
  'a',
  'an',
  'the',
  'and',
  'or',
  'of',
  'to',
  'in',
  'on',
  'for',
  'with',
  'is',
  'are',
  'was',
  'how',
  'what',
  'which',
  'that',
  'this',
  'by',
  'at',
  'from',
  'into',
  'about',
  'as',
  'be',
  'my',
  'your',
  'it',
  'its',
  'do',
  'does',
  'can',
  'could',
  'would',
  'should',
  'please',
]);

function countWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function complexityFromScore(score: number, trivial: boolean): ComplexityLevel {
  // "trivial" is reserved for pleasantries and near-empty prompts; a short but
  // substantive question is still "simple", never "trivial".
  if (trivial) return 'trivial';
  if (score < 0.35) return 'simple';
  if (score < 0.6) return 'moderate';
  if (score < 0.82) return 'complex';
  return 'very-complex';
}

/**
 * Classify one prompt: intent, modality, and a calibrated complexity score.
 * Pure and synchronous so it can run on every keystroke and inside tests.
 */
export function analyzePrompt(input: AnalyzePromptInput): PromptAnalysis {
  const text = input.prompt.trim();
  const charCount = text.length;
  const wordCount = countWords(text);
  const signals: string[] = [];

  const isGreeting = GREETING_PATTERN.test(text);
  const isThanks = !isGreeting && THANKS_PATTERN.test(text);
  const hasCodeBlock = CODE_FENCE_PATTERN.test(text);
  const hasUrl = URL_PATTERN.test(text);
  const hasAttachment = ATTACHMENT_PATTERN.test(text);

  const history = input.history ?? [];
  const previousUser = [...history].reverse().find((message) => message.role === 'user');
  const isFollowUp = Boolean(previousUser) && wordCount <= 24 && FOLLOW_UP_PATTERN.test(text);

  let intent: IntentCategory = 'chat';
  const codeHit = CODE_SIGNALS.find(([, pattern]) => pattern.test(text));
  const mathHit = MATH_SIGNALS.some((pattern) => pattern.test(text));
  const reasoningHit = REASONING_SIGNALS.some((pattern) => pattern.test(text));
  const researchHit = RESEARCH_SIGNALS.some((pattern) => pattern.test(text));
  const translationHit = TRANSLATION_PATTERN.test(text);
  const summarizeHit = SUMMARIZE_PATTERN.test(text);
  const editHit = EDIT_PATTERN.test(text);

  if (isGreeting) {
    intent = 'greeting';
    signals.push('greeting');
  } else if (isThanks) {
    intent = 'greeting';
    signals.push('thanks');
  } else if (translationHit) {
    intent = 'translation';
    signals.push('translation');
  } else if (summarizeHit || (hasAttachment && wordCount <= 80)) {
    intent = 'summarize';
    signals.push(summarizeHit ? 'summarize' : 'attachment');
  } else if (codeHit) {
    intent = codeHit[0];
    signals.push(`code:${codeHit[0]}`);
  } else if (editHit && wordCount <= 40) {
    intent = 'edit';
    signals.push('edit');
  } else if (mathHit) {
    intent = 'math';
    signals.push('math');
  } else if (reasoningHit) {
    intent = 'reasoning';
    signals.push('reasoning');
  } else if (researchHit) {
    intent = 'research';
    signals.push('research');
  }

  if (hasCodeBlock) signals.push('code-block');
  if (hasUrl) signals.push('url');

  let modality: PromptModality = 'text';
  if (hasCodeBlock || intent === 'code' || intent === 'ui')
    modality = 'code';
  else if (intent === 'math') modality = 'math';
  else if (hasAttachment || intent === 'summarize') modality = 'document';
  else if (hasUrl || intent === 'research') modality = 'web';

  // Complexity: a weighted blend of structural and lexical signals. Each term
  // is bounded so a single keyword cannot dominate.
  const lengthTerm = clamp01(Math.log1p(charCount) / Math.log1p(4_000)); // ~1 at 4k chars
  const wordTerm = clamp01(wordCount / 260);
  const codeTerm = hasCodeBlock ? 0.35 : modality === 'code' ? 0.2 : 0;
  const mathTerm = mathHit ? 0.2 : 0;
  const reasoningTerm = reasoningHit ? 0.2 : 0;
  const questionTerm = clamp01((text.match(/\?/g)?.length ?? 0) * 0.05);
  const constraintTerm = clamp01(
    (text.match(
      /\b(?:must|should|also|additionally|make sure|ensure|without|never|always|require)\b/gi,
    )?.length ?? 0) * 0.04,
  );
  const listTerm = /(?:^|\n)\s*(?:\d+[.)]|[-*•])\s+/m.test(text) ? 0.1 : 0;

  const complexityScore = clamp01(
    0.3 * lengthTerm +
      0.15 * wordTerm +
      codeTerm +
      mathTerm +
      reasoningTerm +
      questionTerm +
      constraintTerm +
      listTerm,
  );

  const needsCode =
    intent === 'code' || intent === 'ui' || intent === 'architecture';
  const needsMath = intent === 'math';
  const isTrivial =
    ((isGreeting || isThanks) && !(input.settings?.extendedThinking ?? false)) ||
    // Nothing to classify yet (a stray word or two).
    (wordCount <= 2 && charCount <= 12);

  return {
    text,
    charCount,
    wordCount,
    intent,
    modality,
    complexity: complexityFromScore(complexityScore, isTrivial),
    complexityScore,
    signals: [...new Set(signals)],
    isGreeting,
    isThanks,
    isFollowUp,
    needsCode,
    needsMath,
    hasCodeBlock,
    hasUrl,
    isTrivial,
  };
}

// ----------------------------------------------------------------------------
// Model catalogue
// ----------------------------------------------------------------------------

const TARGET_DEFAULTS: Record<
  Provider,
  Pick<
    ModelTarget,
    'tokensPerSecond' | 'estimatedTtftMs' | 'supportsThinking' | 'supportsTemperature'
  >
> = {
  // OrcaRouter: one OpenAI-compatible hop in front of the upstream model, so
  // TTFT carries the gateway overhead. Thinking is model-specific and is
  // declared per target below.
  tokenrouter: {
    tokensPerSecond: 90,
    estimatedTtftMs: 700,
    supportsThinking: true,
    supportsTemperature: true,
  },
  // NVIDIA NIM hosted endpoints: no published throughput, so these are
  // deliberately conservative estimates until measured. No thinking budget here.
  nvidia: {
    tokensPerSecond: 60,
    estimatedTtftMs: 600,
    supportsThinking: false,
    supportsTemperature: true,
  },
  // Groq LPU: ~500-600 tok/s decode, very low TTFT, no thinking budget.
  groq: {
    tokensPerSecond: 540,
    estimatedTtftMs: 180,
    supportsThinking: false,
    supportsTemperature: true,
  },
  openai: {
    tokensPerSecond: 90,
    estimatedTtftMs: 420,
    supportsThinking: true,
    supportsTemperature: true,
  },
  anthropic: {
    tokensPerSecond: 80,
    estimatedTtftMs: 520,
    supportsThinking: true,
    supportsTemperature: true,
  },
  gemini: {
    tokensPerSecond: 160,
    estimatedTtftMs: 350,
    supportsThinking: true,
    supportsTemperature: true,
  },
  openrouter: {
    tokensPerSecond: 110,
    estimatedTtftMs: 650,
    supportsThinking: true,
    supportsTemperature: true,
  },
};

function target(
  provider: Provider,
  model: string,
  tier: ModelTier,
  label: string,
  overrides: Partial<
    Pick<
      ModelTarget,
      | 'tokensPerSecond'
      | 'estimatedTtftMs'
      | 'supportsThinking'
      | 'supportsTemperature'
      | 'maxOutputTokens'
    >
  > = {},
): ModelTarget {
  const defaults = TARGET_DEFAULTS[provider];
  return {
    provider,
    model,
    tier,
    label,
    tokensPerSecond: overrides.tokensPerSecond ?? defaults.tokensPerSecond,
    estimatedTtftMs: overrides.estimatedTtftMs ?? defaults.estimatedTtftMs,
    supportsThinking: overrides.supportsThinking ?? defaults.supportsThinking,
    supportsTemperature: overrides.supportsTemperature ?? defaults.supportsTemperature,
    maxOutputTokens: overrides.maxOutputTokens ?? 4_096,
  };
}

const sonnet = providers.anthropic.models[0];
const opus = providers.anthropic.models[1];
const haiku = providers.anthropic.models[2];
const geminiFlash = providers.gemini.models[0];
const geminiFlashLite = providers.gemini.models[2];
const groqVersatile = providers.groq.models[0];
const groqInstant = providers.groq.models[2];
const openaiFlagship = providers.openai.models[1];
const openaiMini = providers.openai.models[0];
const openaiNano = providers.openai.models[0];
// Gateway lanes, all real OrcaRouter catalogue ids: GLM 5.3 (reasoning),
// GLM 5.4 (vision/reasoning alternative) and DeepSeek V4.1 Flash (low
// latency). The gateway leads each tier; vendor lanes act as failover.
const gatewayFlagship = providers.tokenrouter.models[0];
const gatewayVision = providers.tokenrouter.models[1];
const gatewayFast = providers.tokenrouter.models[2];

/** Code / UI / architecture: frontier coding models first. */
const CODE_TARGETS: readonly ModelTarget[] = [
  target('tokenrouter', gatewayFlagship, 'code', 'GLM 5.3 (gateway)', {
    maxOutputTokens: 8_192,
    supportsThinking: true,
  }),
  target('anthropic', sonnet, 'code', 'Claude Sonnet', {
    maxOutputTokens: 8_192,
    supportsThinking: true,
  }),
  target('openai', openaiFlagship, 'code', 'GPT-4.1', { maxOutputTokens: 8_192 }),
  target('anthropic', opus, 'code', 'Claude Opus', {
    maxOutputTokens: 8_192,
    tokensPerSecond: 55,
    estimatedTtftMs: 650,
  }),
  target('openrouter', 'anthropic/claude-sonnet-4.6', 'code', 'Claude Sonnet via OpenRouter', {
    maxOutputTokens: 8_192,
  }),
  target('gemini', geminiFlash, 'code', 'Gemini Flash', { maxOutputTokens: 8_192 }),
  target('groq', groqVersatile, 'code', 'Llama 3.3 70B', { maxOutputTokens: 4_096 }),
];

/** Deep math / multi-step reasoning: reasoning-specialized models first. */
const REASONING_TARGETS: readonly ModelTarget[] = [
  target('tokenrouter', gatewayFlagship, 'reasoning', 'GLM 5.3 (high reasoning, gateway)', {
    maxOutputTokens: 8_192,
    supportsThinking: true,
    supportsTemperature: false,
    estimatedTtftMs: 900,
  }),
  target('tokenrouter', gatewayVision, 'reasoning', 'GLM 5.4 (gateway)', {
    maxOutputTokens: 8_192,
    supportsThinking: true,
    supportsTemperature: true,
    estimatedTtftMs: 900,
    tokensPerSecond: 80,
  }),
  target('anthropic', sonnet, 'reasoning', 'Claude Sonnet (adaptive thinking)', {
    maxOutputTokens: 8_192,
    supportsThinking: true,
    supportsTemperature: false,
    estimatedTtftMs: 600,
  }),
  target('gemini', geminiFlash, 'reasoning', 'Gemini Flash (high thinking)', {
    maxOutputTokens: 8_192,
    supportsThinking: true,
    supportsTemperature: false,
  }),
  target('groq', 'openai/gpt-oss-120b', 'reasoning', 'GPT-OSS 120B (Groq reasoning)', {
    maxOutputTokens: 8_192,
    supportsThinking: true,
    supportsTemperature: false,
  }),
  target(
    'openrouter',
    'anthropic/claude-sonnet-4.6',
    'reasoning',
    'Claude Sonnet 4.6 via OpenRouter',
    {
      maxOutputTokens: 8_192,
      supportsThinking: true,
      supportsTemperature: false,
      estimatedTtftMs: 900,
      tokensPerSecond: 60,
    },
  ),
];

/** Real-time chat / greetings / quick edits: ultra-low-latency inference first. */
const FAST_TARGETS: readonly ModelTarget[] = [
  target('tokenrouter', gatewayFast, 'fast', 'DeepSeek V4.1 Flash (gateway)', {
    maxOutputTokens: 1_536,
    estimatedTtftMs: 800,
    tokensPerSecond: 150,
    supportsThinking: true,
    supportsTemperature: false,
  }),
  target('groq', groqVersatile, 'fast', 'Llama 3.3 70B Versatile (Groq)', {
    maxOutputTokens: 1_536,
    estimatedTtftMs: 150,
    tokensPerSecond: 560,
  }),
  target('groq', groqInstant, 'fast', 'Llama 3.1 8B Instant (Groq)', {
    maxOutputTokens: 1_024,
    estimatedTtftMs: 120,
    tokensPerSecond: 620,
  }),
  target('gemini', geminiFlashLite, 'fast', 'Gemini Flash-Lite', {
    maxOutputTokens: 1_024,
    estimatedTtftMs: 300,
  }),
  target('openai', openaiNano, 'fast', 'GPT-4.1 mini', {
    maxOutputTokens: 1_024,
    estimatedTtftMs: 380,
  }),
  target('anthropic', haiku, 'fast', 'Claude Haiku', {
    maxOutputTokens: 1_536,
    estimatedTtftMs: 450,
  }),
];

const BALANCED_TARGETS: readonly ModelTarget[] = [
  target('tokenrouter', gatewayFlagship, 'balanced', 'GLM 5.3 (gateway)', {
    maxOutputTokens: 6_144,
  }),
  target('gemini', geminiFlash, 'balanced', 'Gemini Flash', { maxOutputTokens: 4_096 }),
  target('openai', openaiMini, 'balanced', 'GPT-4.1 mini', { maxOutputTokens: 4_096 }),
  target('anthropic', haiku, 'balanced', 'Claude Haiku', { maxOutputTokens: 4_096 }),
  target('groq', groqVersatile, 'balanced', 'Llama 3.3 70B', { maxOutputTokens: 3_072 }),
  target('openai', openaiFlagship, 'balanced', 'GPT-4.1', { maxOutputTokens: 4_096 }),
];

/** Web-search synthesis: strong grounded writers, no fast lane (cheap models
 *  are not callable with every provider key and write weaker citations). */
const RESEARCH_TARGETS: readonly ModelTarget[] = [
  target('tokenrouter', gatewayFlagship, 'research', 'GLM 5.3 (gateway)', {
    maxOutputTokens: 6_144,
  }),
  target('anthropic', sonnet, 'research', 'Claude Sonnet', { maxOutputTokens: 4_096 }),
  target('gemini', geminiFlash, 'research', 'Gemini Flash', { maxOutputTokens: 4_096 }),
  target('openai', openaiFlagship, 'research', 'GPT-4.1', { maxOutputTokens: 4_096 }),
  target('openrouter', 'openai/gpt-4.1-mini', 'research', 'GPT-4.1 mini via OpenRouter', {
    maxOutputTokens: 4_096,
  }),
  target('groq', groqVersatile, 'research', 'Llama 3.3 70B', { maxOutputTokens: 3_072 }),
];

const TARGETS_BY_TIER: Record<ModelTier, readonly ModelTarget[]> = {
  fast: FAST_TARGETS,
  balanced: BALANCED_TARGETS,
  code: CODE_TARGETS,
  reasoning: REASONING_TARGETS,
  research: RESEARCH_TARGETS,
};

/** Tier precedence for the "Kavora Pro" profile: prefer the strongest lane. */
const PRO_TIER_PROMOTION: Partial<Record<ModelTier, ModelTier>> = {
  balanced: 'code',
};

function adjustTokensForStyle(tokens: number, style: ResponseStylePreference | undefined): number {
  if (style === 'concise') return Math.max(512, Math.round(tokens * 0.6));
  if (style === 'detailed') return Math.min(12_000, Math.round(tokens * 1.5));
  return tokens;
}

function rationaleFor(
  tier: ModelTier,
  analysis: PromptAnalysis,
  settings: UserRoutingSettings,
): string {
  switch (tier) {
    case 'research':
      return 'Web search is on, so the turn is routed to a strong grounded-synthesis model.';
    case 'code':
      return settings.extendedThinking
        ? 'Code/UI/architecture request with extended thinking: frontier coding model with a high thinking budget.'
        : 'Code/UI/architecture request: routed to the top coding tier.';
    case 'reasoning':
      return analysis.needsMath
        ? 'Deep math or multi-step reasoning: routed to a reasoning-specialized model.'
        : 'Extended thinking is on: routed to a reasoning-specialized model.';
    case 'fast':
      return analysis.isFollowUp
        ? 'Short follow-up: routed to the ultra-low-latency lane.'
        : 'Real-time chat or quick edit: routed to the ultra-low-latency lane.';
    default:
      return analysis.complexity === 'complex' || analysis.complexity === 'very-complex'
        ? 'Complex prompt: routed to the balanced tier with a larger output budget.'
        : 'Everyday prompt: routed to the balanced tier.';
  }
}

/**
 * Decide the lane order for one turn.
 *
 * Precedence: web search > code/UI/architecture > extended thinking
 * or math > prompt complexity. `responseStyle` only scales the output budget.
 */
export function routeModel(input: RouteInput): RouteDecision {
  const settings: UserRoutingSettings = input.settings ?? {};
  const analysis = analyzePrompt({ prompt: input.prompt, history: input.history, settings });

  let tier: ModelTier = 'balanced';
  // An explicit reasoning choice must survive other routing signals, including
  // code and web search; those features are composed with reasoning-capable lanes.
  if (settings.extendedThinking) tier = 'reasoning';
  else if (settings.webSearch) tier = 'research';
  else if (analysis.needsCode) tier = 'code';
  else if (
    analysis.needsMath ||
    (analysis.intent === 'reasoning' && analysis.complexityScore >= 0.35)
  ) {
    tier = 'reasoning';
  } else if (
    analysis.complexity === 'trivial' ||
    analysis.complexity === 'simple' ||
    analysis.isFollowUp ||
    analysis.intent === 'edit'
  ) {
    tier = 'fast';
  }
  // Everything else (document/summarize/translation/moderate-to-complex prose) stays balanced.

  if (input.modelId === 'kavora-pro' && PRO_TIER_PROMOTION[tier]) tier = PRO_TIER_PROMOTION[tier]!;

  const pinnedModel = input.modelId
    ? getPinnedModel({ modelId: input.modelId, pinSelectedModel: input.pinSelectedModel })
    : undefined;
  const candidates: readonly ModelTarget[] = pinnedModel
    ? [
        target(
          pinnedModel.provider === 'google' ? 'gemini' : pinnedModel.provider,
          pinnedModel.apiModelId,
          tier,
          pinnedModel.label,
          { supportsThinking: pinnedModel.supportsThinking },
        ),
      ]
    : TARGETS_BY_TIER[tier];
  const primary = candidates[0]!;
  const secondary = candidates[1] ?? candidates[0]!;

  const thinkingLevel: RouteDecision['thinkingLevel'] =
    settings.extendedThinking || tier === 'reasoning'
      ? 'high'
      : tier === 'fast'
        ? 'minimal'
        : 'low';

  const maxOutputTokens = adjustTokensForStyle(primary.maxOutputTokens, settings.responseStyle);
  const instant = analysis.isTrivial && !settings.webSearch;

  return {
    analysis,
    targets: candidates,
    primary,
    secondary,
    // Fast lanes are expected to answer well inside the budget; deep lanes get
    // the same budget so a stalled primary never blocks the failover.
    failoverAfterMs: TTFT_FAILOVER_MS,
    maxOutputTokens: instant ? 0 : maxOutputTokens,
    thinkingLevel,
    temperature: primary.supportsTemperature
      ? tier === 'code' || tier === 'reasoning'
        ? 0.2
        : 0.4
      : undefined,
    instant,
    rationale: pinnedModel
      ? `Exact picker selection: ${pinnedModel.label}; provider failover is disabled.`
      : rationaleFor(tier, analysis, settings),
    ...(pinnedModel ? { pinSelectedModel: true } : {}),
  };
}

// ----------------------------------------------------------------------------
// Lane resolution (which providers are actually usable right now)
// ----------------------------------------------------------------------------

type EnvLike = Record<string, string | undefined>;

function readEnv(env: EnvLike, key: string): string | undefined {
  try {
    return env[key]?.trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Turn a route decision into concrete, key-backed connections.
 *
 * - BYOK (`providerConfig.apiKey`) is a single lane: the user's key and provider
 *   are honoured, with the tier's model for that provider when the catalogue has
 *   one, or the provider's default model otherwise.
 * - Otherwise every server environment key present is a lane, in tier order.
 * - `allowServerProviders=false` with no BYOK yields no lanes (the caller falls
 *   back to the built-in keyless lane or the synthesizer).
 */
export function resolveRouteConnections(
  decision: RouteDecision,
  options: {
    env?: EnvLike;
    providerConfig?: { provider: Provider; apiKey?: string; upstreamModel?: string };
    allowServerProviders?: boolean;
    /** Skip lanes whose provider was recently marked unhealthy (circuit state). */
    excludeProviders?: readonly Provider[];
  } = {},
): Connection[] {
  const env = options.env ?? (typeof process === 'undefined' ? {} : process.env);
  const byokKey = options.providerConfig?.apiKey?.trim();
  const excluded = new Set(options.excludeProviders ?? []);
  const reasoningRequired = decision.primary.tier === 'reasoning';

  if (decision.pinSelectedModel) {
    const selected = decision.targets[0]!;
    if (options.providerConfig) {
      const config = options.providerConfig;
      if (config.provider !== selected.provider) return [];
      if (config.upstreamModel && config.upstreamModel !== selected.model) return [];
      if (byokKey) {
        return [{ provider: selected.provider, apiKey: byokKey, model: selected.model }];
      }
    }
    if (options.allowServerProviders === false || excluded.has(selected.provider)) return [];
    const apiKey = readEnv(env, providers[selected.provider].env);
    return apiKey ? [{ provider: selected.provider, apiKey, model: selected.model }] : [];
  }

  if (byokKey && options.providerConfig) {
    const { provider, upstreamModel } = options.providerConfig;
    const catalogueModel = decision.targets.find(
      (candidate) => candidate.provider === provider,
    )?.model;
    if (reasoningRequired) {
      const model = upstreamModel ?? catalogueModel ?? documentedReasoningModel(provider);
      return model && supportsDocumentedReasoning(provider, model)
        ? [{ provider, apiKey: byokKey, model }]
        : [];
    }
    const tierIndex =
      decision.targets[0]!.tier === 'fast' ? 2 : decision.targets[0]!.tier === 'balanced' ? 0 : 1;
    const fallbackModel =
      (providers[provider].models as readonly string[])[tierIndex] ?? providers[provider].models[0];
    return [
      {
        provider,
        apiKey: byokKey,
        model: upstreamModel ?? catalogueModel ?? fallbackModel,
      },
    ];
  }

  if (options.allowServerProviders === false) return [];

  const lanes: Connection[] = [];
  for (const candidate of decision.targets) {
    if (reasoningRequired && !supportsDocumentedReasoning(candidate.provider, candidate.model))
      continue;
    if (excluded.has(candidate.provider)) continue;
    if (lanes.some((lane) => lane.provider === candidate.provider)) continue;
    const apiKey = readEnv(env, providers[candidate.provider].env);
    if (!apiKey) continue;
    lanes.push({ provider: candidate.provider, model: candidate.model, apiKey });
  }
  return lanes;
}

/** Pick the lanes for a prompt in one call (analysis + routing + key lookup). */
export function routePrompt(
  input: RouteInput & {
    env?: EnvLike;
    providerConfig?: { provider: Provider; apiKey?: string; upstreamModel?: string };
    allowServerProviders?: boolean;
  },
): { decision: RouteDecision; lanes: Connection[] } {
  const decision = routeModel(input);
  const lanes = resolveRouteConnections(decision, {
    env: input.env,
    providerConfig: input.providerConfig,
    allowServerProviders: input.allowServerProviders,
  });
  return { decision, lanes };
}

/** User-safe telemetry summary of a decision (never includes keys). */
export function describeRoute(
  decision: RouteDecision,
  lanes: readonly Connection[] = [],
): {
  tier: ModelTier;
  intent: IntentCategory;
  complexity: ComplexityLevel;
  primary: { provider: Provider; model: string } | null;
  secondary: { provider: Provider; model: string } | null;
  lanes: Array<{ provider: Provider; model: string }>;
  failoverAfterMs: number;
  rationale: string;
} {
  return {
    tier: decision.primary.tier,
    intent: decision.analysis.intent,
    complexity: decision.analysis.complexity,
    primary: lanes[0] ? { provider: lanes[0].provider, model: lanes[0].model } : null,
    secondary: lanes[1]
      ? { provider: lanes[1].provider, model: lanes[1].model }
      : lanes[0]
        ? { provider: decision.secondary.provider, model: decision.secondary.model }
        : null,
    lanes: lanes.map((lane) => ({ provider: lane.provider, model: lane.model })),
    failoverAfterMs: decision.failoverAfterMs,
    rationale: decision.rationale,
  };
}

// ----------------------------------------------------------------------------
// Failover streaming: skip a lane that misses the TTFT budget
// ----------------------------------------------------------------------------

/** Link one lane to the caller's signal so abandoning a lane stops its upstream work. */
function createLaneAbort(callerSignal: AbortSignal | undefined): {
  signal: AbortSignal;
  abort: (reason?: unknown) => void;
  dispose: () => void;
} {
  const controller = new AbortController();
  const onCallerAbort = () => {
    if (!controller.signal.aborted) controller.abort(callerSignal?.reason);
  };
  if (callerSignal) {
    if (callerSignal.aborted) onCallerAbort();
    else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }
  return {
    signal: controller.signal,
    abort: (reason) => {
      if (!controller.signal.aborted) controller.abort(reason);
    },
    dispose: () => callerSignal?.removeEventListener('abort', onCallerAbort),
  };
}

const TTFT_TIMEOUT_MESSAGE = 'Live stream exceeded its first-token budget.';

/**
 * Stream a completion from the first lane that produces a first token inside
 * its time-to-first-token budget, failing over transparently otherwise.
 *
 * Guarantees:
 * - A lane that errors or exceeds `ttftBudgetMs` *before its first token* is
 *   abandoned and the next lane starts; nothing reaches the caller, so the
 *   consumer sees one continuous stream with zero interruption.
 * - Once a lane has emitted a token the stream stays on that lane (switching
 *   mid-answer would stitch two different responses together); later errors
 *   propagate to the caller.
 * - All lanes failing raises the last error so the caller can map it to a
 *   typed provider error.
 */
export async function* streamWithFailover(
  lanes: readonly Connection[],
  messages: readonly RouterMessage[],
  signal?: AbortSignal,
  options: FailoverStreamOptions = {},
): AsyncGenerator<string> {
  if (lanes.length === 0) throw new Error('No provider lane is available for this turn.');
  const streamImpl = options.streamImpl ?? streamProvider;
  const now = options.now ?? Date.now;
  const ttftBudgetMs = options.ttftBudgetMs ?? TTFT_FAILOVER_MS;

  let lastError: unknown;
  for (let index = 0; index < lanes.length; index += 1) {
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    const lane = lanes[index]!;
    const isLast = index === lanes.length - 1;
    const laneAbort = createLaneAbort(signal);
    const startedAt = now();
    let ttftTimer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let emitted = false;

    const iterator = streamImpl(lane, [...messages], laneAbort.signal, {
      maxOutputTokens: options.maxOutputTokens,
      temperature: options.temperature,
      modelId: options.modelId,
      extendedThinking: options.extendedThinking,
      thinkingLevel: options.thinkingLevel,
      fetchImpl: options.fetchImpl,
      // A retry inside one lane would blow the TTFT budget; failover is the retry.
      noRetry: true,
      firstChunkMs: ttftBudgetMs,
      onUsage: options.onUsage,
      onFinish: options.onFinish,
    })[Symbol.asyncIterator]();

    try {
      // First token: race the lane against its budget.
      const first = await Promise.race([
        iterator.next().then(
          (result) => ({ kind: 'chunk' as const, result }),
          (error: unknown) => ({ kind: 'error' as const, error }),
        ),
        new Promise<{ kind: 'timeout' }>((resolve) => {
          ttftTimer = setTimeout(() => resolve({ kind: 'timeout' }), ttftBudgetMs);
          // Never keep a Node process alive just for the watchdog.
          if (typeof ttftTimer === 'object' && ttftTimer !== null && 'unref' in ttftTimer) {
            (ttftTimer as unknown as { unref: () => void }).unref();
          }
        }),
      ]);
      if (ttftTimer !== undefined) clearTimeout(ttftTimer);

      if (first.kind === 'timeout') {
        timedOut = true;
        // Stop the stalled lane's upstream work. The pending `next()` settles
        // through the abort, so `return()` is queued rather than awaited here
        // (awaiting it would block until the stalled lane reacts).
        laneAbort.abort(new DOMException(TTFT_TIMEOUT_MESSAGE, 'TimeoutError'));
        void iterator.return?.(undefined).catch(() => undefined);
        lastError = new DOMException(
          `No first token from ${providers[lane.provider].name} within ${ttftBudgetMs}ms.`,
          'TimeoutError',
        );
        options.onLane?.({ lane, index, reason: 'ttft-exceeded', ttftMs: now() - startedAt });
        continue;
      }

      if (first.kind === 'error') {
        if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
        lastError = first.error;
        options.onLane?.({
          lane,
          index,
          reason: 'error',
          ttftMs: now() - startedAt,
          error: first.error instanceof Error ? first.error.message : String(first.error),
        });
        if (!isLast) continue;
        throw first.error;
      }

      if (
        first.result.done ||
        typeof first.result.value !== 'string' ||
        !first.result.value.trim()
      ) {
        // A lane that closes or yields only an empty delta has not produced an
        // answer token: treat it as a failure and fail over before output.
        const empty = new Error(`${providers[lane.provider].name} returned no text.`);
        lastError = empty;
        options.onLane?.({
          lane,
          index,
          reason: 'error',
          ttftMs: now() - startedAt,
          error: 'empty',
        });
        if (!isLast) continue;
        throw empty;
      }

      options.onLane?.({ lane, index, reason: 'first-token', ttftMs: now() - startedAt });
      emitted = true;
      yield first.result.value;

      // Remainder of the answer: stay on this lane.
      for (;;) {
        const result = await iterator.next();
        if (result.done) return;
        if (signal?.aborted) {
          laneAbort.abort(signal.reason);
          await iterator.return?.(undefined).catch(() => undefined);
          throw signal.reason ?? new DOMException('Aborted', 'AbortError');
        }
        yield result.value;
      }
    } catch (error) {
      if (ttftTimer !== undefined) clearTimeout(ttftTimer);
      if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      if (timedOut) continue;
      lastError = error;
      options.onLane?.({
        lane,
        index,
        reason: 'error',
        ttftMs: now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
      });
      // Text already reached the caller: switching lanes now would stitch two
      // different answers together, so the error propagates instead.
      if (emitted || isLast) throw error;
      continue;
    } finally {
      if (ttftTimer !== undefined) clearTimeout(ttftTimer);
      laneAbort.dispose();
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error('Every provider lane failed before producing a first token.');
}

// ----------------------------------------------------------------------------
// Prompt text similarity (shared by the router and the speculative engine)
// ----------------------------------------------------------------------------

/** Lowercase, strip punctuation/control characters, and collapse whitespace. */
export function normalizeSemanticText(text: string): string {
  return (
    text
      .replace(/\u0000/g, ' ')
      // Fenced code is content, but its fence markers are not: keep the inner text.
      .replace(/```[^\n]*\n?/g, ' ')
      .replace(/[^\p{L}\p{N}\s+#./-]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase()
  );
}

/** Light stemming so "routes", "routing", "routed" share a token where cheap. */
function stemToken(token: string): string {
  if (token.length <= 3) return token;
  if (token.endsWith("'s")) return stemToken(token.slice(0, -2));
  if (token.endsWith("ies'") && token.length > 4) return `${token.slice(0, -3)}y`;
  if (token.endsWith('ies') && token.length > 4) return `${token.slice(0, -3)}y`;
  if (token.endsWith('sses') && token.length > 5) return token.slice(0, -2);
  if (token.endsWith('ss')) return token;
  if (token.endsWith('ing') && token.length > 5) return token.slice(0, -3);
  if (token.endsWith('ed') && token.length > 4) return token.slice(0, -2);
  if (token.endsWith('s') && token.length > 3) return token.slice(0, -1);
  return token;
}

/** Content tokens (stop words removed, lightly stemmed), in original order. */
export function semanticTokens(text: string): string[] {
  // Hyphens, slashes, and dots separate words ("multi-tenant" == "multi tenant"),
  // so a re-punctuated prompt still matches the draft it grew from.
  return normalizeSemanticText(text)
    .split(/[\s./-]+/)
    .map((token) => token.replace(/^[.+-]+|[.+-]+$/g, ''))
    .filter((token) => token.length > 0 && !STOP_WORDS.has(token))
    .map(stemToken);
}

/** FNV-1a over the ordered content tokens; two seeds give a 64-bit hex digest. */
export function semanticHash(text: string): string {
  const tokens = semanticTokens(text);
  const source = tokens.join('\u0001');
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let index = 0; index < source.length; index += 1) {
    const code = source.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ code, 0x811c9dc5) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

/** Longest common subsequence length over two token lists (bounded inputs only). */
function lcsLength(a: readonly string[], b: readonly string[]): number {
  const width = b.length + 1;
  let previous = new Uint16Array(width);
  let current = new Uint16Array(width);
  for (let i = 1; i <= a.length; i += 1) {
    const tokenA = a[i - 1]!;
    for (let j = 1; j <= b.length; j += 1) {
      current[j] =
        tokenA === b[j - 1] ? previous[j - 1]! + 1 : Math.max(previous[j]!, current[j - 1]!);
    }
    [previous, current] = [current, previous];
  }
  return previous[b.length]!;
}

/** Token count above which the O(n*m) LCS is skipped in favour of a prefix scan. */
const LCS_MAX_TOKENS = 64;

/**
 * Similarity between a speculative draft and the prompt the user actually
 * submitted, in 0..1 and symmetric.
 *
 * Pure Jaccard punishes the common case (the user kept typing after the pause,
 * so the draft is a prefix of the final prompt). The score is therefore a blend
 * of ordered coverage (how much of the shorter text reappears, in order, inside
 * the longer one), token containment, and set overlap (Jaccard) so that
 * "draft + a few more words" scores high while a topic change does not. Drafts
 * shorter than three content tokens carry too little intent to predict from, so
 * they only match an identical prompt.
 */
export function semanticSimilarity(a: string, b: string): number {
  const tokensA = semanticTokens(a);
  const tokensB = semanticTokens(b);
  if (tokensA.length === 0 || tokensB.length === 0) {
    // Both empty (e.g. "hi" vs "hi!") or one empty: only identical normalized text matches.
    return normalizeSemanticText(a) === normalizeSemanticText(b) ? 1 : 0;
  }
  if (tokensA.join('\u0001') === tokensB.join('\u0001')) return 1;

  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let intersection = 0;
  for (const token of setA) if (setB.has(token)) intersection += 1;
  const union = setA.size + setB.size - intersection;
  const jaccard = union === 0 ? 0 : intersection / union;
  const containment = intersection / Math.min(setA.size, setB.size);

  const shortest = Math.min(tokensA.length, tokensB.length);
  const longest = Math.max(tokensA.length, tokensB.length);
  let common: number;
  if (longest <= LCS_MAX_TOKENS) {
    common = lcsLength(tokensA, tokensB);
  } else {
    common = 0;
    while (common < shortest && tokensA[common] === tokensB[common]) common += 1;
  }
  const coverage = common / shortest;

  const score = 0.6 * coverage + 0.25 * containment + 0.15 * jaccard;
  if (shortest < 3) return Math.min(score, SIMILARITY_THRESHOLD - 0.01);
  return Math.min(1, Math.max(0, score));
}

/**
 * Predict the stable "core" of a draft that is still being typed: trailing
 * function words and dangling punctuation are noise the user has not finished
 * yet, so they are dropped before hashing or speculating on the intent.
 */
export function predictDraftCore(draft: string): { core: string; droppedTail: string } {
  const trimmed = draft.replace(/\s+$/, '');
  const words = trimmed.split(/(\s+)/); // keeps separators so we can rejoin exactly
  const lastNonEmpty = findLastNonEmptyIndex(words);
  if (lastNonEmpty < 0) return { core: trimmed, droppedTail: '' };
  const lastWord = words[lastNonEmpty]!.replace(
    /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu,
    '',
  ).toLowerCase();
  if (
    TRAILING_FUNCTION_WORDS.has(lastWord) &&
    countContentWords(words.slice(0, lastNonEmpty).join('')) >= 2
  ) {
    const core = words
      .slice(0, lastNonEmpty)
      .join('')
      .replace(/[\s,;:]+$/, '');
    return { core, droppedTail: trimmed.slice(core.length) };
  }
  return { core: trimmed.replace(/[\s,;:]+$/, ''), droppedTail: '' };
}

function findLastNonEmptyIndex(words: string[]): number {
  for (let index = words.length - 1; index >= 0; index -= 1) {
    if (words[index]!.trim().length > 0) return index;
  }
  return -1;
}

function countContentWords(text: string): number {
  return semanticTokens(text).length;
}

// ----------------------------------------------------------------------------
// Speculative-input thresholds (shared by the browser hook and the server)
// ----------------------------------------------------------------------------

/** Pause length and minimum draft size before a background speculation fires. */
export const SPECULATIVE_INPUT_THRESHOLDS = Object.freeze({
  pauseMs: 180,
  minChars: 18,
  minWords: 4,
});

/** True when a draft is long enough to be worth speculating on. */
export function meetsSpeculativeThreshold(
  text: string,
  thresholds: { minChars: number; minWords: number } = SPECULATIVE_INPUT_THRESHOLDS,
): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const words = trimmed.split(/\s+/).filter(Boolean).length;
  return trimmed.length >= thresholds.minChars || words >= thresholds.minWords;
}

// ----------------------------------------------------------------------------
// BYOK header helpers (the speculative route mirrors /api/chat's header contract)
// ----------------------------------------------------------------------------

/** Parse the BYOK routing headers exactly as `/api/chat` understands them. */
export function readProviderHeaders(headers: Headers): {
  provider?: Provider;
  apiKey?: string;
  model?: string;
} {
  const rawProvider = headers.get('x-kavora-provider')?.trim();
  const rawKey = headers.get('x-kavora-api-key')?.trim();
  const rawModel = headers.get('x-kavora-model')?.trim();
  if (!rawProvider || !isProvider(rawProvider)) return {};
  return {
    provider: rawProvider,
    ...(rawKey && /^[!-~]{8,512}$/.test(rawKey) ? { apiKey: rawKey } : {}),
    ...(rawModel && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(rawModel)
      ? { model: rawModel }
      : {}),
  };
}
