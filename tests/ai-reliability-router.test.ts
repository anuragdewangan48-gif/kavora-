import { describe, expect, it } from 'vitest';
import { decideReliability } from '@/lib/ai/reliability';

describe('reliability router', () => {
  it('uses fast path for simple greetings', () => {
    const decision = decideReliability({
      messages: [{ role: 'user', content: 'hi' }],
      latestUserText: 'hi',
    });
    expect(decision.tier).toBe('fast');
    expect(decision.verifyBeforePresent).toBe(false);
    expect(decision.reinforcePrompt).toBe(false);
  });

  it('uses fast path for simple transforms', () => {
    const decision = decideReliability({
      messages: [{ role: 'user', content: 'Rewrite this to be more polite: send me the file now.' }],
      latestUserText: 'Rewrite this to be more polite: send me the file now.',
    });
    expect(decision.tier).toBe('fast');
    expect(decision.verifyBeforePresent).toBe(false);
  });

  it('uses standard path for normal coding questions', () => {
    const decision = decideReliability({
      messages: [{ role: 'user', content: 'How do I debounce a function in TypeScript?' }],
      latestUserText: 'How do I debounce a function in TypeScript?',
    });
    expect(decision.tier).toBe('standard');
    expect(decision.reinforcePrompt).toBe(true);
    expect(decision.verifyBeforePresent).toBe(false);
  });

  it('uses strict path for current factual questions', () => {
    const decision = decideReliability({
      messages: [{ role: 'user', content: 'What is the latest inflation rate in the US today?' }],
      latestUserText: 'What is the latest inflation rate in the US today?',
    });
    expect(decision.tier).toBe('strict');
    expect(decision.verifyBeforePresent).toBe(true);
    // "inflation rate" is classified as financial (more specific than generic current events).
    expect(decision.domain).toBe('financial');
  });

  it('uses strict path for high-risk medical factual questions', () => {
    const decision = decideReliability({
      messages: [{ role: 'user', content: 'What dosage of amoxicillin is recommended for adults?' }],
      latestUserText: 'What dosage of amoxicillin is recommended for adults?',
    });
    expect(decision.tier).toBe('strict');
    expect(decision.domain).toBe('medical');
  });

  it('uses strict path for high-risk web search current info', () => {
    const decision = decideReliability({
      messages: [{ role: 'user', content: 'What is the latest NVIDIA stock price?' }],
      latestUserText: 'What is the latest NVIDIA stock price?',
      webSearch: true,
    });
    expect(decision.tier).toBe('strict');
    expect(decision.verifyBeforePresent).toBe(true);
    expect(decision.signals).toContain('web_search');
  });

  it('uses standard reinforcement for low-risk web search lookups', () => {
    const decision = decideReliability({
      messages: [{ role: 'user', content: 'Who is Ada Lovelace?' }],
      latestUserText: 'Who is Ada Lovelace?',
      webSearch: true,
    });
    expect(decision.tier).toBe('standard');
    expect(decision.reinforcePrompt).toBe(true);
  });
});
