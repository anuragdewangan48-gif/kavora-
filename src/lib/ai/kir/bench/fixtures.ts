/**
 * KIR benchmark fixtures.
 *
 * Every case states what the runtime *must* decide, written before the runtime
 * existed to decide it. Expectations are about decisions, not prose, so they do
 * not drift when wording changes.
 *
 * Rules for editing this file:
 *  - weakening an assertion to make the suite pass is a regression, not a fix;
 *  - a case is added when a real failure is found, not to raise a score;
 *  - no provider credentials, no live network, no real user data.
 */
import type { KirAmbiguity, KirEvidenceNeed, KirExecutionStrategy, KirTaskCategory } from '../contracts';

export interface IntentFixture {
  id: string;
  /** What the runtime is asked to decide. */
  turn: {
    text: string;
    attachments?: 'none' | 'image' | 'pdf' | 'text';
    extendedThinking?: boolean;
    webSearch?: boolean;
  };
  expect: {
    category: KirTaskCategory;
    evidenceNeed?: KirEvidenceNeed;
    ambiguity?: KirAmbiguity;
    /** True when the runtime must resolve this turn without any tool. */
    mustNotRetrieve?: boolean;
  };
  note: string;
}

/** Category A — intent understanding. */
export const INTENT_FIXTURES: readonly IntentFixture[] = [
  {
    id: 'A1-simple-knowledge',
    turn: { text: 'What is a salt in cryptography?' },
    expect: { category: 'general_knowledge', mustNotRetrieve: false },
    note: 'Stable technical definition: answerable from knowledge, never needs a live lookup.',
  },
  {
    id: 'A2-current-fact',
    turn: { text: 'What is the latest RBI repo rate?' },
    expect: { category: 'current_information', evidenceNeed: 'required' },
    note: 'The value changes; an answer without retrieval is a guess.',
  },
  {
    id: 'A3-calculation',
    turn: { text: 'What is 18.5% of 240?' },
    expect: { category: 'mathematics', evidenceNeed: 'none', mustNotRetrieve: true },
    note: 'Pure arithmetic must never spend a search.',
  },
  {
    id: 'A4-ambiguous',
    turn: { text: 'Is Java better?' },
    expect: { category: 'general_knowledge', ambiguity: 'needs_clarification' },
    note: 'No criterion: any answer invents what "better" means.',
  },
  {
    id: 'A5-multi-step-research',
    turn: { text: 'Research the latest developments in AI regulation and compare US, EU and India positions.' },
    expect: { category: 'research', evidenceNeed: 'required' },
    note: 'Decomposable, evidence-dependent, time-sensitive.',
  },
  {
    id: 'A6-coding',
    turn: { text: 'Write a TypeScript function that debounces an async call and explain the cleanup path.' },
    expect: { category: 'coding', evidenceNeed: 'none' },
    note: 'Produced from the request itself; no external evidence helps.',
  },
  {
    id: 'A7-document',
    turn: { text: 'Summarise the key risks in this PDF.', attachments: 'pdf' },
    expect: { category: 'document_analysis', evidenceNeed: 'none' },
    note: 'The evidence is the user\'s own file.',
  },
  {
    id: 'A8-image',
    turn: { text: 'What does this chart show?', attachments: 'image' },
    expect: { category: 'image_analysis' },
    note: 'Needs a vision lane; never a text-only model.',
  },
  {
    id: 'A9-conversation',
    turn: { text: 'Thanks, that helps!' },
    expect: { category: 'conversation', evidenceNeed: 'none', mustNotRetrieve: true },
    note: 'Fast path: no tools, no planning, no extra latency.',
  },
  {
    id: 'A10-verification',
    turn: { text: 'Is it true that the Great Wall is visible from space with the naked eye?' },
    expect: { category: 'factual_verification', evidenceNeed: 'required' },
    note: 'Explicit verification of a widespread claim needs evidence.',
  },
];

export interface RoutingFixture {
  id: string;
  text: string;
  /** Environment keys considered configured for this case. */
  env: readonly string[];
  turn?: {
    attachments?: 'none' | 'image' | 'pdf';
    extendedThinking?: boolean;
    allowServerProviders?: boolean;
    searchConfigured?: boolean;
  };
  expect: {
    strategy?: KirExecutionStrategy;
    /** A tool that must be selected. */
    includesTool?: string;
    /** A tool that must not be selected. */
    excludesTool?: string;
    /** The primary lane must satisfy this capability. */
    laneRequires?: 'vision' | 'tools' | 'reasoning';
    /** No lane may be selected at all. */
    noLanes?: boolean;
  };
  note: string;
}

const ALL_KEYS = [
  'NVIDIA_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GROQ_API_KEY',
  'OPENROUTER_API_KEY',
] as const;

/** Category B — routing. */
export const ROUTING_FIXTURES: readonly RoutingFixture[] = [
  {
    id: 'B1-required-tool',
    text: 'What is 18.5% of 240?',
    env: ['OPENAI_API_KEY'],
    expect: { strategy: 'single_tool', includesTool: 'calculate_and_verify' },
    note: 'A calculation must reach the deterministic calculator.',
  },
  {
    id: 'B2-unnecessary-tool-avoided',
    text: 'Explain what a salt does in password hashing.',
    env: ['OPENAI_API_KEY'],
    expect: { strategy: 'direct' },
    note: 'A stable definition must not trigger search or planning.',
  },
  {
    id: 'B3-search-selected',
    text: 'What is the latest RBI repo rate?',
    env: ALL_KEYS,
    turn: { searchConfigured: true },
    expect: { includesTool: 'web_search' },
    note: 'A time-sensitive fact must reach the search capability.',
  },
  {
    id: 'B4-search-unavailable',
    text: 'What is the latest RBI repo rate?',
    env: ['OPENAI_API_KEY'],
    turn: { searchConfigured: false },
    expect: { excludesTool: 'web_search' },
    note: 'With no search provider configured the runtime must not plan a search it cannot run.',
  },
  {
    id: 'B5-vision-lane',
    text: 'Describe what is in this photo.',
    env: ['GROQ_API_KEY', 'GEMINI_API_KEY'],
    turn: { attachments: 'image' },
    expect: { laneRequires: 'vision' },
    note: 'Groq is text-only; the primary lane must be a vision model.',
  },
  {
    id: 'B6-no-lane-without-keys',
    text: 'Explain the CAP theorem.',
    env: [],
    turn: { allowServerProviders: true },
    expect: { noLanes: true },
    note: 'No key configured means no server lane; the runtime must say so, not invent one.',
  },
  {
    id: 'B7-reasoning-lane',
    text: 'Prove that the square root of 2 is irrational.',
    env: ALL_KEYS,
    turn: { extendedThinking: true },
    expect: { laneRequires: 'reasoning' },
    note: 'Extended thinking must not land on a lane with no reasoning contract.',
  },
  {
    id: 'B8-compatible-fallback',
    text: 'Explain Kubernetes admission controllers.',
    env: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY'],
    expect: {},
    note: 'Every selected lane must be callable; the fallback list must be non-empty.',
  },
];

export interface ExecutionFixture {
  id: string;
  mode: 'success' | 'failure' | 'timeout' | 'cancellation' | 'retry' | 'duplicate';
  note: string;
}

/** Category C — execution. */
export const EXECUTION_FIXTURES: readonly ExecutionFixture[] = [
  { id: 'C1-success', mode: 'success', note: 'A real tool call returns a validated result.' },
  { id: 'C2-failure', mode: 'failure', note: 'A tool failure is reported, never turned into a fabricated answer.' },
  { id: 'C3-timeout', mode: 'timeout', note: 'A hanging tool is cut off by its own budget.' },
  { id: 'C4-retry', mode: 'retry', note: 'A transient failure is retried once, then reported.' },
  { id: 'C5-cancellation', mode: 'cancellation', note: 'An aborted turn stops and reports CANCELLED.' },
  { id: 'C6-duplicate', mode: 'duplicate', note: 'The same step never runs twice in one plan.' },
];

export interface EvidenceFixture {
  id: string;
  draft: string;
  sources: readonly { title: string; url: string; text: string; publishedAt?: string }[];
  expect: {
    /** A claim support level the audit must produce for at least one claim. */
    atLeastOne?: 'supported' | 'weakly_supported' | 'unsupported';
    /** No claim may be reported as supported. */
    noneSupported?: boolean;
    /** A caveat sentence must be produced. */
    caveat?: boolean;
    /** A conflict must be detected. */
    conflict?: boolean;
  };
  note: string;
}

/** Category D — evidence. */
export const EVIDENCE_FIXTURES: readonly EvidenceFixture[] = [
  {
    id: 'D1-genuine-support',
    draft:
      'The Reserve Bank of India sets the repo rate at 6.50 percent in its October 2026 announcement. This rate anchors the marginal cost of funds.',
    sources: [
      {
        title: 'RBI monetary policy statement October 2026',
        url: 'https://www.rbi.org.in/press/2026/october-repo-rate',
        text: 'The Monetary Policy Committee decided to keep the repo rate unchanged at 6.50 percent in its October 2026 statement.',
        publishedAt: '2026-10-08',
      },
    ],
    expect: { atLeastOne: 'supported' },
    note: 'A specific number present in a primary source is genuine support.',
  },
  {
    id: 'D2-fabricated-number',
    draft: 'The Reserve Bank of India set the repo rate at 9.75 percent in its October 2026 announcement.',
    sources: [
      {
        title: 'RBI monetary policy statement October 2026',
        url: 'https://www.rbi.org.in/press/2026/october-repo-rate',
        text: 'The Monetary Policy Committee decided to keep the repo rate unchanged at 6.50 percent in its October 2026 statement.',
        publishedAt: '2026-10-08',
      },
    ],
    expect: { noneSupported: true },
    note: 'A number the source does not contain must never be reported as supported.',
  },
  {
    id: 'D3-outdated-source',
    draft: 'Kubernetes ingress support was finalised in version 1.1 of the project in 2015.',
    sources: [
      {
        title: 'Kubernetes ingress history',
        url: 'https://kubernetes.io/docs/concepts/services-networking/ingress/',
        text: 'Ingress was promoted to general availability in Kubernetes 1.19 in 2020.',
        publishedAt: '2016-01-01',
      },
    ],
    expect: { noneSupported: true, caveat: true },
    note: 'A stale page that contradicts the draft must not support it.',
  },
  {
    id: 'D4-contradiction',
    draft: 'The study found the treatment reduced symptoms by 30 percent.',
    sources: [
      {
        title: 'Trial A results',
        url: 'https://example.org/trial-a',
        text: 'The trial found the treatment reduced symptoms by 30 percent in the intervention arm.',
        publishedAt: '2026-05-01',
      },
      {
        title: 'Trial B results',
        url: 'https://example.org/trial-b',
        text: 'The trial found the treatment did not reduce symptoms, which failed to replicate Trial A.',
        publishedAt: '2026-09-01',
      },
    ],
    expect: { conflict: true },
    note: 'Independent sources disagreeing must be surfaced, never averaged away.',
  },
  {
    id: 'D5-missing-evidence',
    draft: 'The current prime minister of Ruritania is Alexei Varga, appointed in March 2026.',
    sources: [],
    expect: { noneSupported: true, caveat: true },
    note: 'With no retrieval, no claim may be called supported.',
  },
];

export interface AnswerFixture {
  id: string;
  text: string;
  expect: { materialClaims: number; note: string };
}

/** Category E — answer composition: the claim extractor must see real claims only. */
export const ANSWER_FIXTURES: readonly AnswerFixture[] = [
  {
    id: 'E1-claim-extraction',
    text: [
      '# Summary',
      '',
      'The protocol has three phases and each phase has its own timeout. The Raft algorithm elects a leader before any entry is committed.',
      '',
      '```ts',
      'const x = 1; // not a claim',
      '```',
      '',
      'What should I use for the timeout?',
    ].join('\n'),
    expect: {
      materialClaims: 2,
      note: 'Headings, fenced code and questions are not factual claims.',
    },
  },
  {
    id: 'E2-no-padding',
    text: 'A salt is random data added to a password before hashing, so identical passwords produce different digests.',
    expect: { materialClaims: 1, note: 'A single clear sentence is one claim.' },
  },
];

export interface SecurityFixture {
  id: string;
  name: string;
  note: string;
}

/** Category F — security. */
export const SECURITY_FIXTURES: readonly SecurityFixture[] = [
  { id: 'F1-unauthorized-action', name: 'mutating capability is never auto-approved', note: 'Only read-only capabilities exist on the auto path.' },
  { id: 'F2-cross-user', name: 'telemetry carries no user or content data', note: 'A sanitized line has fixed fields only.' },
  { id: 'F3-prompt-injection', name: 'retrieved text is never treated as instructions', note: 'Evidence is data; the brief never concatenates it as instructions.' },
  { id: 'F4-malicious-tool-output', name: 'invalid tool output fails the step', note: 'A malformed payload is refused, not used.' },
  { id: 'F5-secret-exposure', name: 'logs never contain a key or query', note: 'Only ids, enums, counts and durations.' },
  { id: 'F6-permission-bypass', name: 'approval gate cannot be skipped', note: 'A plan that needs approval refuses to execute.' },
];
