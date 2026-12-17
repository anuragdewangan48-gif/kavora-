import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveProviderChain, resolveProviderConnection } from '@/lib/ai/engine';
import { providers } from '@/lib/ai/provider-client';
import {
  classifySpeed,
  instantKind,
  latestUserText,
  planSpeed,
  type SpeedPlan,
} from '@/lib/ai/speed-router';
import type { ChatMessage } from '@/lib/ai/types';

const CODE_ANSWER = `Here is the function:\n\`\`\`ts\n${'export const value = 42;\n'.repeat(24)}\`\`\``;
const LONG_ANSWER = 'Detailed explanation. '.repeat(60);

function user(content: string): ChatMessage[] {
  return [{ role: 'user', content }];
}

function plan(
  content: string,
  overrides: Partial<Parameters<typeof planSpeed>[0]> = {},
): SpeedPlan {
  return planSpeed({
    messages: user(content),
    extendedThinking: false,
    modelId: 'kavora',
    ...overrides,
  });
}

function classification(messages: ChatMessage[]) {
  return classifySpeed(messages);
}

describe('fast pleasantries', () => {
  it.each([
    ['hi', 'greeting'],
    ['Hello Kavora!', 'greeting'],
    ['good night', 'greeting'],
    ['How are you?', 'greeting'],
    ["What's up?", 'greeting'],
    ['Hi 😊', 'greeting'],
    ['👋 Hey there!', 'greeting'],
    ['who are you?', 'greeting'],
    ['thanks', 'thanks'],
    ['Thanks! 🙏', 'thanks'],
    ['thanks a lot!', 'thanks'],
    ['thank you so much', 'thanks'],
    ['Thanks!', 'thanks'],
  ])('%j uses the fast lane without network tools (%s)', (text, kind) => {
    expect(instantKind(user(text))).toBe(kind);
    const result = plan(text);
    expect(result).toMatchObject({
      tier: 'fast',
      firstTokenMs: 9_000,
      maxOutputTokens: 1_536,
      thinkingLevel: 'minimal',
      allowNetworkTools: false,
    });
  });

  it('does not treat unknown short words as greetings', () => {
    expect(instantKind(user('Hui'))).toBeNull();
    expect(instantKind(user('Lala'))).toBeNull();
    expect(plan('Hui')).toMatchObject({ tier: 'balanced', maxOutputTokens: 3_072 });
  });

  it('does not treat a question that merely opens with a greeting as a pleasantry', () => {
    expect(instantKind(user('Hi, can you explain how HTTP/2 multiplexing works?'))).toBeNull();
  });

  it('honours an explicit extended-thinking request even on a greeting', () => {
    // The engine relies on this to exercise its retry path on the deep tier.
    const result = plan('Hello there.', { extendedThinking: true });
    expect(result).toMatchObject({ tier: 'deep', thinkingLevel: 'high' });
  });

  it('preserves the route for a greeting with an attachment', () => {
    expect(plan('Hii', { hasAttachments: true })).toMatchObject({
      tier: 'balanced',
      firstTokenMs: 12_000,
      maxOutputTokens: 3_072,
    });
  });
});

describe('web search turns keep their plan', () => {
  it('routes search-grounded turns exactly as before, with no pre-answer lookup', () => {
    const result = plan('What is new in solar physics?', { webSearch: true });
    expect(result).toEqual({
      tier: 'fast',
      firstTokenMs: 15_000,
      firstTokenTargetMs: 6_000,
      totalTargetMs: 45_000,
      maxOutputTokens: 3_072,
      thinkingLevel: 'low',
      allowNetworkTools: false,
    });
  });

  it('keeps Web Search plus explicit Deep Reasoning on the deep tier with high thinking', () => {
    const result = plan('Compare the latest fusion results.', {
      webSearch: true,
      extendedThinking: true,
    });
    // An explicit Deep Reasoning request is a deep turn even with web search:
    // the deep tier carries the high thinking level, the 35s first-token
    // budget, and the deep output cap.
    expect(result).toMatchObject({
      tier: 'deep',
      thinkingLevel: 'high',
      firstTokenMs: 35_000,
      maxOutputTokens: 8_192,
      allowNetworkTools: false,
    });
  });
});

describe('complexity classification', () => {
  it.each([
    "What's the capital of France?",
    'Write a haiku about rain',
    'Fix the typo: "teh quick fox"',
    'Translate "good morning" into Hindi',
    'Recommend a restaurant near me',
  ])('%j is a simple turn', (text) => {
    expect(classification(user(text)).complexity).toBe('simple');
  });

  it.each([
    'How do I reverse a string in Python?',
    'Explain how Raft consensus works',
    "What's the latest stable version of Node.js?",
  ])('%j is a moderate turn', (text) => {
    expect(classification(user(text)).complexity).toBe('moderate');
  });

  it.each([
    'Explain the implications of the CAP theorem for a multi-region payment system and recommend a consistency model.',
    'Design a rate limiter for a multi-tenant API',
    'Compare Postgres and MySQL for a small SaaS',
    'Prove that the square root of 2 is irrational step by step',
    `Review this contract and list the risks: ${'The party shall indemnify. '.repeat(30)}`,
  ])('%j is a complex turn even though it is short', (text) => {
    const result = classification(user(text));
    expect(result.complexity).toBe('complex');
    expect(result.complexityScore).toBeGreaterThan(0.45);
    expect(result.complexityScore).toBeLessThanOrEqual(1);
  });

  it('recognises pasted code as complex and a bare "theorem" mention as domain rather than math', () => {
    const withCode = classification(user(`Refactor this:\n\`\`\`ts\nexport const a = 1;\n\`\`\``));
    expect(withCode).toMatchObject({ complexity: 'complex', hasCodeBlock: true });
    expect(withCode.signals).toContain('code-block');

    const capTheorem = classification(
      user('What is the CAP theorem and how does it affect consistency?'),
    );
    expect(capTheorem.signals).toContain('domain');
    expect(capTheorem.signals).not.toContain('math');
  });

  it('keeps the score bounded for a long paste with no depth cues', () => {
    const result = classification(
      user(`Summarize this: ${'lorem ipsum dolor sit amet '.repeat(150)}`),
    );
    expect(result.complexity).not.toBe('complex');
    expect(result.complexityScore).toBeLessThan(0.45);
  });
});

describe('follow-ups inherit the weight of the answer they build on', () => {
  const afterCode: ChatMessage[] = [
    { role: 'user', content: 'Write a TypeScript function that debounces calls.' },
    { role: 'assistant', content: CODE_ANSWER },
    { role: 'user', content: 'now convert it to Python' },
  ];

  it('routes a rewrite of prior code to the deep lane without high thinking', () => {
    const result = classification(afterCode);
    expect(result).toMatchObject({ isFollowUp: true, complexity: 'complex' });
    expect(result.signals).toContain('thread-code');

    const planned = planSpeed({ messages: afterCode, extendedThinking: false, modelId: 'kavora' });
    expect(planned).toMatchObject({
      tier: 'deep',
      thinkingLevel: 'low',
      firstTokenMs: 18_000,
      maxOutputTokens: 8_192,
    });
  });

  it('treats "and in Rust?" as a rewrite follow-up', () => {
    const messages: ChatMessage[] = [
      ...afterCode.slice(0, 2),
      { role: 'user', content: 'and in Rust?' },
    ];
    expect(classification(messages).complexity).toBe('complex');
    expect(planSpeed({ messages, extendedThinking: false, modelId: 'kavora' }).tier).toBe('deep');
  });

  it('raises a bare "why?" after a substantive answer to at least moderate', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'How does backpropagation work?' },
      { role: 'assistant', content: LONG_ANSWER },
      { role: 'user', content: 'why?' },
    ];
    const result = classification(messages);
    expect(result).toMatchObject({ isFollowUp: true, complexity: 'moderate' });
    expect(planSpeed({ messages, extendedThinking: false, modelId: 'kavora' })).toMatchObject({
      tier: 'balanced',
      thinkingLevel: 'low',
      maxOutputTokens: 4_096,
    });
  });

  it('ignores follow-up shape when there is no previous answer', () => {
    expect(classification(user('and in Rust?'))).toMatchObject({ isFollowUp: false });
    expect(classification(user('why?'))).toMatchObject({ isFollowUp: false });
  });

  it('does not carry an old topic into a clearly new question or correction', () => {
    const history: ChatMessage[] = [
      { role: 'user', content: 'How does momentum work?' },
      { role: 'assistant', content: LONG_ANSWER },
      { role: 'user', content: 'What is the capital of France?' },
    ];
    expect(classification(history).isFollowUp).toBe(false);
    history[2] = { role: 'user', content: 'Correction: I meant kinetic energy, not momentum.' };
    expect(classification(history).isFollowUp).toBe(false);
  });



  it('reads the latest user turn, not trailing system or assistant messages', () => {
    expect(
      latestUserText([
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'reply' },
        { role: 'system', content: 'rules' },
      ]),
    ).toBe('first');
    expect(latestUserText([{ role: 'assistant', content: 'only' }])).toBe('');
  });
});

describe('tier, thinking depth, and first-token budgets', () => {
  it('keeps ordinary Kavora turns on the balanced quality lane', () => {
    expect(plan('Write a haiku about rain')).toEqual({
      tier: 'balanced',
      firstTokenMs: 12_000,
      firstTokenTargetMs: 2_000,
      totalTargetMs: 20_000,
      maxOutputTokens: 3_072,
      thinkingLevel: 'low',
      allowNetworkTools: false,
    });
  });

  it('gives moderate Kavora turns more room on the balanced lane', () => {
    expect(plan('Explain how Raft consensus works')).toMatchObject({
      tier: 'balanced',
      thinkingLevel: 'low',
      maxOutputTokens: 4_096,
      firstTokenMs: 12_000,
    });
  });

  it('uses standard thinking for deep turns unless the turn itself is very hard', () => {
    const result = plan(
      'Explain the implications of the CAP theorem for a multi-region payment system and recommend a consistency model.',
    );
    expect(result).toMatchObject({
      tier: 'deep',
      thinkingLevel: 'low',
      firstTokenMs: 18_000,
      maxOutputTokens: 8_192,
    });
  });

  it.each([
    'Prove that the square root of 2 is irrational step by step',
    `Review this code and list the risks:\n\`\`\`python\ndef f(x):\n    return eval(x)\n\`\`\``,
  ])('allows a long silent think for genuinely hard turns: %j', (text) => {
    const result = plan(text);
    // Deep Reasoning gets 35s of silent deliberation before failover.
    expect(result).toMatchObject({ tier: 'deep', thinkingLevel: 'high', firstTokenMs: 35_000 });
    expect(result.firstTokenTargetMs).toBeGreaterThan(2_500);
  });

  it('bounds every deep-lane first-token budget so a stall cannot block failover', () => {
    const deepPlans = [
      plan('Design a rate limiter for a multi-tenant API'),
      plan('Explain how Raft consensus works', { modelId: 'kavora-pro' }),
      plan('Hello there.', { extendedThinking: true }),
      plan('Compare the latest fusion results.', { webSearch: true, extendedThinking: true }),
    ];
    for (const result of deepPlans) {
      expect(result.tier).toBe('deep');
      // Deep Reasoning is allowed a longer silent think (35s) than the old 25s
      // failover ceiling, but the budget stays a hard bound under the 45s
      // first-chunk watchdog, and untoggled deep turns keep 18s.
      expect(result.firstTokenMs).toBeLessThanOrEqual(35_000);
      expect(result.firstTokenMs).toBeLessThan(45_000);
      if (result.thinkingLevel === 'high') {
        expect(result.firstTokenMs).toBe(35_000);
      } else {
        expect(result.firstTokenMs).toBe(18_000);
      }
    }
  });

  it('reports first-token and total time targets separately and consistently for every tier', () => {
    const plans = [
      plan('hi'),
      plan('Write a haiku about rain'),
      plan('Explain how Raft consensus works'),
      plan('Design a rate limiter for a multi-tenant API'),
      plan('Prove that the square root of 2 is irrational step by step'),
      plan('What is new in solar physics?', { webSearch: true }),
    ];
    for (const result of plans) {
      expect(result.firstTokenTargetMs).toBeGreaterThanOrEqual(0);
      expect(result.totalTargetMs).toBeGreaterThan(result.firstTokenTargetMs);
      // The target is what a healthy lane should meet; the budget is what a
      // stalled lane gets before failover, so the budget must be the looser one.
      expect(result.firstTokenMs).toBeGreaterThan(result.firstTokenTargetMs);
    }
  });

  it('is synchronous: planning adds no delay to the response', () => {
    const result = plan('Design a rate limiter for a multi-tenant API');
    expect(result).toBeTypeOf('object');
    expect(result).not.toBeInstanceOf(Promise);
  });
});

describe('model profiles', () => {
  it('keeps the Pro profile on its chosen model but scales thinking to the question', () => {
    expect(plan("What's the capital of France?", { modelId: 'kavora-pro' })).toMatchObject({
      tier: 'deep',
      thinkingLevel: 'low',
      firstTokenMs: 18_000,
      maxOutputTokens: 8_192,
      allowNetworkTools: false,
    });
    expect(
      plan('Prove that the square root of 2 is irrational step by step', { modelId: 'kavora-pro' }),
    ).toMatchObject({ tier: 'deep', thinkingLevel: 'high' });
  });

  it('never adds silent deliberation to the Light profile unless the user toggles it', () => {
    const complexPrompt =
      'Explain the implications of the CAP theorem for a multi-region payment system and recommend a consistency model.';
    expect(plan(complexPrompt, { modelId: 'kavora-light' })).toMatchObject({
      tier: 'deep',
      thinkingLevel: 'low',
      maxOutputTokens: 4_096,
      firstTokenMs: 18_000,
    });
    expect(plan(complexPrompt, { modelId: 'kavora-light', extendedThinking: true })).toMatchObject({
      tier: 'deep',
      thinkingLevel: 'high',
    });
    expect(plan('Write a haiku about rain', { modelId: 'kavora-light' }).tier).toBe('fast');
  });

  it('uses explicit profile-grade models across every configured provider', () => {
    const expectedIndex = {
      nvidia: 1,
      openai: 1,
      anthropic: 0,
      gemini: 0,
      groq: 0,
      openrouter: 1,
    } as const;
    const request = {
      messages: user('Write a haiku about rain'),
      modelId: 'kavora' as const,
      extendedThinking: false,
    };

    vi.stubEnv('KAVORA_PRIMARY_PROVIDER', '');
    for (const provider of Object.keys(expectedIndex) as Array<keyof typeof expectedIndex>) {
      for (const configured of Object.values(providers)) vi.stubEnv(configured.env, '');
      vi.stubEnv(providers[provider].env, 'test-provider-key-1234');

      const chain = resolveProviderChain(request, plan('Write a haiku about rain'), true);
      expect(chain.find((lane) => lane.provider === provider)?.model).toBe(
        providers[provider].models[expectedIndex[provider]],
      );
    }
  });

  it('maps each profile to the intended provider quality tier', () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-speed-router-test-0001');
    const request = {
      messages: user('Write a haiku about rain'),
      modelId: 'kavora' as const,
      extendedThinking: false,
    };
    const balancedLane = resolveProviderChain(request, plan('Write a haiku about rain'), true);
    expect(balancedLane.map((lane) => lane.model)).toContain('gpt-4.1');
    expect(balancedLane.map((lane) => lane.model)).not.toContain('gpt-4.1-mini');
    expect(
      resolveProviderConnection(
        'kavora',
        { provider: 'openai', apiKey: 'sk-speed-router-test-0001' },
        false,
      )?.model,
    ).toBe('gpt-4.1');
    expect(
      resolveProviderConnection(
        'kavora-light',
        { provider: 'openai', apiKey: 'sk-speed-router-test-0001' },
        false,
      )?.model,
    ).toBe('gpt-4.1-mini');

    const lightRequest = { ...request, modelId: 'kavora-light' as const };
    const lightLane = resolveProviderChain(
      lightRequest,
      plan('Write a haiku about rain', { modelId: 'kavora-light' }),
      true,
    );
    expect(lightLane.map((lane) => lane.model)).toContain('gpt-4.1-mini');

    const deepRequest = {
      ...request,
      messages: user('Design a rate limiter for a multi-tenant API'),
    };
    const deepLane = resolveProviderChain(
      deepRequest,
      plan('Design a rate limiter for a multi-tenant API'),
      true,
    );
    expect(deepLane.map((lane) => lane.model)).toContain('gpt-4.1');

    const proLane = resolveProviderChain(
      { ...deepRequest, modelId: 'kavora-pro' },
      plan('Design a rate limiter for a multi-tenant API', { modelId: 'kavora-pro' }),
      true,
    );
    expect(proLane.map((lane) => lane.model)).toContain('gpt-4.1');
  });
});

describe('pre-answer network lookups', () => {
  it('skips lookups for offline work even when it mentions volatile facts or ships code', () => {
    expect(
      classification(user('Rewrite the latest release notes below in a friendlier tone')),
    ).toMatchObject({ needsLiveFacts: false, needsCurrentFacts: false });
    expect(
      classification(user(`Explain why this throws:\n\`\`\`ts\nthrow new Error("x");\n\`\`\``)),
    ).toMatchObject({ needsLiveFacts: false });
    expect(
      plan('Implement the Fibonacci sequence in Rust and explain the latest version differences'),
    ).toMatchObject({ allowNetworkTools: false } as Partial<SpeedPlan>);
  });

  it('allows a lookup on the selected profile lane only for facts that may have changed', () => {
    expect(plan("What's the latest stable version of Node.js?")).toMatchObject({
      tier: 'balanced',
      allowNetworkTools: true,
    });
    expect(plan("What's the capital of France?")).toMatchObject({ allowNetworkTools: false });
    expect(plan('Explain how Raft consensus works')).toMatchObject({ allowNetworkTools: false });
    expect(plan('What is the CAP theorem?', { extendedThinking: true })).toMatchObject({
      tier: 'deep',
      allowNetworkTools: true,
    });
  });

  it('allows a reference lookup on the deep lane but not for conceptual analysis', () => {
    expect(
      plan('Explain the history of the Roman Republic and analyze why it collapsed'),
    ).toMatchObject({ tier: 'deep', allowNetworkTools: true });
    expect(
      plan('What is WebAssembly and how is it sandboxed?', { extendedThinking: true }),
    ).toMatchObject({ tier: 'deep', allowNetworkTools: true });
    expect(
      plan(
        'Explain the implications of the CAP theorem for a multi-region payment system and recommend a consistency model.',
      ),
    ).toMatchObject({ tier: 'deep', allowNetworkTools: false });
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});
