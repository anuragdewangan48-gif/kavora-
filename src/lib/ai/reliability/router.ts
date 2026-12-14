import { classifySpeed, instantKind } from '@/lib/ai/speed-router';
import type { ChatMessage } from '@/lib/ai/types';
import type { ReliabilityDecision, ReliabilityDomain, ReliabilityTier } from './types';

const EXPLICIT_VERIFY_PATTERN =
  /\b(?:fact[- ]?check|verify|double[- ]?check|are you sure|is (?:it|this|that) (?:true|correct|accurate|real|right|wrong)|is it true that|confirm (?:this|that|whether)|source(?:s)?\s+(?:for|please)|cite (?:your )?sources?|with sources?|evidence(?:-based)?|prove it|can you prove)\b/i;

const CURRENT_INFO_PATTERN =
  /\b(?:latest|recent|today|tonight|yesterday|this (?:week|month|year|morning|evening)|right now|currently|current|as of|up[- ]?to[- ]?date|breaking|news|live|just announced|newly|recently)\b/i;

const HIGH_STAKES_DOMAIN_PATTERNS: Array<[ReliabilityDomain, RegExp]> = [
  ['medical', /\b(?:diagnos\w*|symptom\w*|treatment\w*|medication\w*|dosage\w*|drug\w*|prescription\w*|side effect\w*|disease\w*|cancer\w*|diabetes\w*|blood pressure\w*|pregnan\w*|vaccine\w*|clinical\w*|medical advice|health (?:advice|risk|condition))\b/i],
  ['legal', /\b(?:law(?:s|ful)?|legal(?:ly)?|lawsuit\w*|contract\w*|liability\w*|sue|suing|attorney\w*|court\w*|statute\w*|regulation\w*|compliance\w*|copyright\w*|trademark\w*|gdpr|hipaa|terms? of service|visa|immigration)\b/i],
  ['financial', /\b(?:tax(?:es|ation)?\b|invest(?:ing|ment)?\w*|stock price\w*|share price\w*|crypto(?:currency)?\w*|bitcoin\w*|ethereum\w*|portfolio\w*|financial advice|mortgage\w*|interest rate\w*|inflation rate\w*|sec filing\w*|earnings\w*|revenue\w*|market cap\w*)\b/i],
  ['security', /\b(?:vulnerability\w*|cve-\d{4}-\d+|exploit\w*|malware\w*|ransomware\w*|data breach\w*|zero[- ]day\w*|authentication bypass|sql injection|xss|security advisory)\b/i],
  ['scientific', /\b(?:peer[- ]review\w*|clinical trial\w*|study (?:shows|found|suggests|proves)|scientific (?:consensus|evidence)|meta[- ]analysis|randomi[sz]ed|placebo|p-?value|statistically significant)\b/i],
  ['statistics', /\b(?:\d+(?:\.\d+)?%|\b(?:percentage|rate|mortality|incidence|prevalence|population|gdp|unemployment|average|median)\b.*\b(?:is|are|was|were|reached|fell|rose)\b)/i],
];

const SIMPLE_TRANSFORM_PATTERN =
  /^(?:please\s+)?(?:rewrite|rephrase|paraphrase|translate|convert|summari[sz]e|shorten|make (?:this|it) (?:shorter|longer|formal|casual|friendly|polite)|fix (?:grammar|spelling|punctuation|typos?)|proofread|format|capitalize|lowercase|uppercase|turn this into|put this in)\b/i;

const CREATIVE_PATTERN =
  /^(?:please\s+)?(?:write|draft|compose|brainstorm|invent|make up|create|generate)\s+(?:a\s+|an\s+|some\s+)?(?:poem|story|joke|song|haiku|slogan|tagline|name|title|caption|tweet|bio|fiction|dialogue|script|scene)\b/i;

const PURE_OPINION_PATTERN =
  /^(?:what do you think|how do you feel|which do you prefer|do you like|what'?s your (?:favorite|opinion|take))\b/i;

const FACTUAL_QUESTION_PATTERN =
  /\b(?:who|what|when|where|which|how many|how much|is it true|did|does|was|were|are there|has|have|can you confirm)\b/i;

function detectDomain(text: string): { domain: ReliabilityDomain; signals: string[] } {
  const signals: string[] = [];
  for (const [domain, pattern] of HIGH_STAKES_DOMAIN_PATTERNS) {
    const match = text.match(pattern);
    if (match) {
      signals.push(`domain:${domain}`);
      return { domain, signals };
    }
  }
  return { domain: 'none', signals };
}

function isSimpleTransform(text: string): boolean {
  if (!SIMPLE_TRANSFORM_PATTERN.test(text)) return false;
  // Long or question-heavy transforms may contain factual claims; keep them standard.
  if (text.length > 500) return false;
  if (/\?/.test(text)) return false;
  if (CURRENT_INFO_PATTERN.test(text)) return false;
  return true;
}

function isCreativeLowRisk(text: string): boolean {
  if (!CREATIVE_PATTERN.test(text)) return false;
  if (CURRENT_INFO_PATTERN.test(text)) return false;
  if (FACTUAL_QUESTION_PATTERN.test(text) && text.length > 180) return false;
  return true;
}

function isSimpleConversational(text: string, messages: ChatMessage[]): boolean {
  const kind = instantKind(messages);
  if (kind) return true;
  const trimmed = text.trim();
  if (trimmed.length <= 24 && /^(?:ok(?:ay)?|sure|got it|cool|nice|great|yep|nope|yes|no|go on|continue|thanks|thank you)[!. ]*$/i.test(trimmed)) {
    return true;
  }
  return false;
}

export interface ReliabilityRouterInput {
  messages: ChatMessage[];
  webSearch?: boolean;
  extendedThinking?: boolean;
  hasAttachments?: boolean;
  /** The latest user message content (resolved). */
  latestUserText: string;
}

/**
 * Classify a turn's reliability requirements.
 *
 * The router is pure and synchronous. It must never add network calls and it
 * must not run expensive verification on low-risk turns.
 */
export function decideReliability(input: ReliabilityRouterInput): ReliabilityDecision {
  const text = input.latestUserText.trim();
  const signals: string[] = [];

  if (isSimpleConversational(text, input.messages)) {
    return {
      tier: 'fast',
      reason: 'simple_conversation',
      verifyBeforePresent: false,
      reinforcePrompt: false,
      domain: 'none',
      signals: ['conversational'],
    };
  }

  if (isSimpleTransform(text)) {
    return {
      tier: 'fast',
      reason: 'simple_transform',
      verifyBeforePresent: false,
      reinforcePrompt: false,
      domain: 'none',
      signals: ['transform'],
    };
  }

  if (isCreativeLowRisk(text) && !input.webSearch) {
    return {
      tier: 'fast',
      reason: 'creative_low_risk',
      verifyBeforePresent: false,
      reinforcePrompt: false,
      domain: 'none',
      signals: ['creative'],
    };
  }

  if (PURE_OPINION_PATTERN.test(text) && !input.webSearch && !CURRENT_INFO_PATTERN.test(text)) {
    return {
      tier: 'fast',
      reason: 'opinion_prompt',
      verifyBeforePresent: false,
      reinforcePrompt: false,
      domain: 'none',
      signals: ['opinion'],
    };
  }

  const domain = detectDomain(text);
  signals.push(...domain.signals);

  const explicitVerify = EXPLICIT_VERIFY_PATTERN.test(text);
  if (explicitVerify) signals.push('explicit_verify');

  const hasCurrentInfo = CURRENT_INFO_PATTERN.test(text);
  if (hasCurrentInfo) signals.push('current_info');

  const speed = classifySpeed(input.messages);
  if (speed.needsCurrentFacts) signals.push('speed:current_facts');
  if (speed.needsLiveFacts) signals.push('speed:live_facts');

  const asksFactualQuestion = FACTUAL_QUESTION_PATTERN.test(text);
  if (asksFactualQuestion) signals.push('factual_question');

  // Web search turns are evidence-bearing by design (current information / grounded answers).
  // Treat as strict when the query is high-risk or explicitly factual/current; otherwise standard
  // with prompt reinforcement (heuristic checks still run, but no buffering/extra LLM pass).
  if (input.webSearch) {
    signals.push('web_search');
    const highRiskSearch =
      domain.domain !== 'none' ||
      explicitVerify ||
      hasCurrentInfo ||
      speed.needsCurrentFacts ||
      /\b(?:price|cost|worth|value|rate|score|result|winner|election|ceo|president|law|regulation|ban|approved|study|research|evidence|statistic|percentage|how many|how much|when did|is it true|true or false)\b/i.test(
        text,
      );
    const tier: ReliabilityTier = highRiskSearch ? 'strict' : 'standard';
    return {
      tier,
      reason: highRiskSearch ? 'web_search_high_risk' : 'web_search_grounded',
      verifyBeforePresent: tier === 'strict',
      reinforcePrompt: true,
      domain: domain.domain === 'none' && hasCurrentInfo ? 'current_events' : domain.domain,
      signals,
    };
  }

  // Explicit verification requests are strict when we may have evidence or can check.
  if (explicitVerify && (asksFactualQuestion || domain.domain !== 'none' || hasCurrentInfo)) {
    return {
      tier: 'strict',
      reason: 'explicit_verification_request',
      verifyBeforePresent: true,
      reinforcePrompt: true,
      domain: domain.domain === 'none' && hasCurrentInfo ? 'current_events' : domain.domain,
      signals,
    };
  }

  // High-stakes factual domains.
  if (domain.domain !== 'none') {
    const tier: ReliabilityTier = asksFactualQuestion || hasCurrentInfo ? 'strict' : 'standard';
    return {
      tier,
      reason: `high_stakes_domain:${domain.domain}`,
      verifyBeforePresent: tier === 'strict',
      reinforcePrompt: true,
      domain: domain.domain,
      signals,
    };
  }

  // Current information without web search: reinforce prompt and mark strict when clearly time-sensitive.
  if (hasCurrentInfo && asksFactualQuestion) {
    return {
      tier: 'strict',
      reason: 'current_factual_question',
      verifyBeforePresent: true,
      reinforcePrompt: true,
      domain: 'current_events',
      signals,
    };
  }

  // Substantial factual / technical questions get standard reinforcement (no buffering).
  if (asksFactualQuestion || speed.needsLiveFacts || speed.needsCurrentFacts) {
    return {
      tier: 'standard',
      reason: 'factual_or_research_question',
      verifyBeforePresent: false,
      reinforcePrompt: true,
      domain: hasCurrentInfo ? 'current_events' : 'none',
      signals,
    };
  }

  // Default: standard for normal answers, fast for very small casual/non-factual turns.
  if (text.length < 40 && !asksFactualQuestion && !/\d/.test(text)) {
    return {
      tier: 'fast',
      reason: 'short_low_risk',
      verifyBeforePresent: false,
      reinforcePrompt: false,
      domain: 'none',
      signals: [...signals, 'short'],
    };
  }

  return {
    tier: 'standard',
    reason: 'default_standard',
    verifyBeforePresent: false,
    reinforcePrompt: true,
    domain: 'none',
    signals,
  };
}
